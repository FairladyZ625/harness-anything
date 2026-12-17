// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { createZstdDecompress } from "node:zlib";
import * as tar from "tar";
import { serializePersistedCanonicalEvent, type PersistedCanonicalEventV1 } from "@harness-anything/kernel";
import { DOC_CODEC_ID, DOC_POLICY_ID } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  RAW_ARTIFACT_MEDIA_TYPE,
  RAW_ARTIFACT_POLICY_ID,
} from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import {
  BASE_BACKUP_ARCHIVE_ROOT,
  COLD_BLOB_SIZE_THRESHOLD_BYTES,
  createHotSetTracker,
  hydrateReplicaSeed,
  listLedgerClaimedContentObjects,
  openSqliteEventStore,
  startBaseBackup,
} from "../src/index.ts";
import { prepareSqlBaseBackup } from "../src/postgres/pg-basebackup.ts";
import { openReplicaProjection } from "../src/replica-projection.ts";
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

test("ledger claim scan skips 340k liveness events and retains opaque blob claims", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-ledger-claims-"));
  t.after(() => removeTempRepository(root));
  const ledgerPath = path.join(root, "ledger.sqlite");
  const store = openSqliteEventStore({ repoId: "claim-scan", databasePath: ledgerPath, generation: 1 });
  store.close();

  const ledger = new DatabaseSync(ledgerPath);
  const insert = ledger.prepare(
    "INSERT INTO event(revision, op_id, event_json, digest, occurred_at) VALUES (?, ?, ?, ?, ?)",
  );
  const heartbeat = JSON.stringify({
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
    payload: { runtimeSessionId: "fixture", liveness: "live" },
  });
  const claimSha = "a".repeat(64);
  try {
    ledger.exec("BEGIN");
    for (let revision = 1; revision <= 340_000; revision++)
      insert.run(revision, `op_${revision}`, heartbeat, "fixture", "2026-12-09T00:00:00.000Z");
    insert.run(
      340_001,
      "op_blob_claim",
      JSON.stringify({
        schema: "unknown-forward-event/v1",
        type: "future_blob_claim",
        nested: { blob: { sha256: claimSha } },
      }),
      "fixture",
      "2026-12-09T00:00:00.000Z",
    );
    ledger.exec("COMMIT");
  } catch (error) {
    ledger.exec("ROLLBACK");
    throw error;
  } finally {
    ledger.close();
  }

  const delay = monitorEventLoopDelay({ resolution: 10 });
  const enforce = process.env.HA_ENFORCE_PERF_TIMING === "1";
  let yielded = false;
  const turn = setImmediate(() => {
    yielded = true;
  });
  delay.enable();
  const workerNames: string[] = [];
  const onWorker = (worker: { readonly threadName?: string }) => {
    if (typeof worker.threadName === "string") workerNames.push(worker.threadName);
  };
  process.on("worker", onWorker);
  try {
    assert.deepEqual(await listLedgerClaimedContentObjects(ledgerPath), [claimSha]);
    assert.ok(yielded, "claim scan must let the main event loop run before resolving");
    assert.equal(workerNames.includes("fleet-claims"), true);
  } finally {
    process.off("worker", onWorker);
    clearImmediate(turn);
    delay.disable();
    t.diagnostic(`claim scan event-loop delay=${delay.max / 1e6}ms limit=50ms enforced=${enforce}`);
  }
  if (enforce) assert.ok(delay.max / 1e6 < 50, `claim scan event-loop delay was ${delay.max / 1e6}ms`);
});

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

test("createHotSetTracker keeps live document_head artifacts hot and cold-classifies retired artifacts and terminal runtime payloads", () => {
  const tracker = createHotSetTracker();
  const liveDispatchArtifact = sha256("live-dispatch-json");
  const smallRetiredArtifact = sha256("small-retired-artifact");
  const largeSupersededArtifact = sha256("large-superseded-artifact");
  const replacementArtifact = sha256("replacement-artifact");
  const terminalRuntimeResult = sha256("terminal-runtime-result");
  const reopenedRuntimeResult = sha256("reopened-runtime-result");
  const largeActiveArtifact = sha256("large-active-artifact");
  const largeCorePlan = sha256("large-core-plan");
  const largeDecision = sha256("large-decision");
  const sharedHotAndCold = sha256("shared-blob");

  tracker.observeEvent(makeTaskCreatedEvent(1, "task_done1"));
  tracker.observeEvent(makeTaskCreatedEvent(2, "task_live1"));
  tracker.observeEvent(makeTaskCreatedEvent(3, "task_reopen1"));
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-hotset",
      revision: 4,
      changes: [
        {
          path: "tasks/task_done1-slug/artifacts/dispatches/dispatch_06b3815947270090897d4f0d.json",
          sha256: liveDispatchArtifact,
          size: 2599,
          mediaType: "text/plain",
        },
        {
          path: "tasks/task_done1-slug/artifacts/small.log",
          sha256: smallRetiredArtifact,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES - 1,
        },
        {
          path: "tasks/task_done1-slug/artifacts/big-trace.bin",
          sha256: largeSupersededArtifact,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 4096,
        },
        {
          path: "tasks/task_done1-slug/task_plan.md",
          sha256: largeCorePlan,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 2048,
        },
        {
          path: "tasks/task_live1-slug/artifacts/active.bin",
          sha256: largeActiveArtifact,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 8192,
        },
        {
          path: "decisions/dec_001.md",
          sha256: largeDecision,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 1024,
        },
        {
          path: "tasks/task_done1-slug/artifacts/shared.bin",
          sha256: sharedHotAndCold,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 128,
        },
        {
          path: "facts/fact_001.md",
          sha256: sharedHotAndCold,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 128,
        },
        {
          path: "decisions/dec_002.md",
          sha256: sha256("superseded-decision"),
          size: 4096,
        },
        {
          path: "decisions/dec_003.md",
          sha256: sha256("historical-only"),
          size: 4096,
        },
      ],
    }),
  );
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-hotset",
      revision: 5,
      changes: [
        {
          path: "tasks/task_done1-slug/artifacts/small.log",
          baseBlobSha256: smallRetiredArtifact,
          retire: true,
        },
        {
          path: "tasks/task_done1-slug/artifacts/big-trace.bin",
          baseBlobSha256: largeSupersededArtifact,
          sha256: replacementArtifact,
          size: 512,
        },
        {
          path: "tasks/task_done1-slug/artifacts/shared.bin",
          baseBlobSha256: sharedHotAndCold,
          retire: true,
        },
        {
          path: "decisions/dec_002.md",
          sha256: sha256("current-decision"),
          size: 4096,
        },
        {
          path: "facts/fact_002.md",
          sha256: sha256("superseded-decision"),
          size: 4096,
        },
        {
          path: "decisions/dec_003.md",
          sha256: sha256("current-only"),
          size: 4096,
        },
      ],
    }),
  );
  // Runtime outcome linked via runtimeSessionId -> taskId (real agent-runtime-event/v1 shape).
  tracker.observeEvent({
    schema: "agent-runtime-event/v1",
    eventId: "ev_rt_bind_1",
    workspaceRevision: 6,
    opId: "op_rt_bind_1",
    type: "runtime_session_task_bound",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.000Z",
    payload: {
      runtimeSessionId: "runtime_done1",
      taskId: "task_done1",
      executionId: "exe_1",
      providerSessionId: "prov_1",
      transcriptRef: "file:.harness/runtime/dispatches/d1.jsonl",
    },
  } as unknown as PersistedCanonicalEventV1);
  tracker.observeEvent({
    schema: "agent-runtime-event/v1",
    eventId: "ev_rt_out_1",
    workspaceRevision: 7,
    opId: "op_rt_out_1",
    type: "runtime_session_outcome_observed",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.500Z",
    payload: {
      runtimeSessionId: "runtime_done1",
      outcome: "succeeded",
      exitCode: 0,
      resultRef: `artifact:runtime-result/sha256/${terminalRuntimeResult}`,
      result: { sha256: terminalRuntimeResult, size: 8192, mediaType: "text/plain; charset=utf-8" },
    },
  } as unknown as PersistedCanonicalEventV1);
  tracker.observeEvent({
    schema: "agent-runtime-event/v1",
    eventId: "ev_rt_bind_2",
    workspaceRevision: 8,
    opId: "op_rt_bind_2",
    type: "runtime_session_task_bound",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.600Z",
    payload: {
      runtimeSessionId: "runtime_reopen1",
      taskId: "task_reopen1",
      executionId: "exe_2",
      providerSessionId: "prov_2",
      transcriptRef: "file:.harness/runtime/dispatches/d2.jsonl",
    },
  } as unknown as PersistedCanonicalEventV1);
  tracker.observeEvent({
    schema: "agent-runtime-event/v1",
    eventId: "ev_rt_out_2",
    workspaceRevision: 9,
    opId: "op_rt_out_2",
    type: "runtime_session_outcome_observed",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.700Z",
    payload: {
      runtimeSessionId: "runtime_reopen1",
      outcome: "succeeded",
      exitCode: 0,
      resultRef: `artifact:runtime-result/sha256/${reopenedRuntimeResult}`,
      result: { sha256: reopenedRuntimeResult, size: 8192, mediaType: "text/plain; charset=utf-8" },
    },
  } as unknown as PersistedCanonicalEventV1);
  tracker.observeEvent(makeTaskCompletedEvent(10, "task_done1"));
  tracker.observeEvent(makeTaskCompletedEvent(11, "task_reopen1"));
  // Real kernel lifecycle event (execution_started without payload.task) moves reopened task back to active.
  tracker.observeEvent({
    schema: "task-event/v1",
    eventId: "ev_reopen_12",
    workspaceRevision: 12,
    opId: "op_reopen_12",
    taskId: "task_reopen1",
    type: "execution_started",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:03.000Z",
    payload: {},
  } as unknown as PersistedCanonicalEventV1);

  const result = tracker.finalize();
  assert.equal(result.coldCount, 3);
  assert.equal(result.hotCount, 11);
  const byHash = new Map(result.entries.map((entry) => [entry.sha256, entry.tier]));
  assert.equal(byHash.get(liveDispatchArtifact), "hot", "live document_head dispatch JSON must stay hot");
  assert.equal(byHash.get(replacementArtifact), "hot", "current document_head artifact revision must stay hot");
  assert.equal(byHash.get(largeSupersededArtifact), "cold", "superseded terminal-task artifact is cold");
  assert.equal(byHash.get(smallRetiredArtifact), "cold", "retired terminal-task artifact is cold");
  assert.equal(byHash.get(terminalRuntimeResult), "cold", "terminal-task runtime outcome result is cold");
  assert.equal(byHash.get(reopenedRuntimeResult), "hot", "reopened task runtime result returns to hot");
  assert.equal(byHash.get(largeActiveArtifact), "hot");
  assert.equal(byHash.get(largeCorePlan), "hot");
  assert.equal(byHash.get(largeDecision), "hot");
  assert.equal(byHash.get(sharedHotAndCold), "hot");
  assert.equal(byHash.get(sha256("superseded-decision")), "hot");
  assert.equal(byHash.get(sha256("current-decision")), "hot");
  assert.equal(byHash.get(sha256("historical-only")), "hot");
  assert.equal(byHash.get(sha256("current-only")), "hot");
  assert.equal(result.entries.at(-1)?.tier, "cold");
});

test("createHotSetTracker preserves explicitly configured legacy options", () => {
  const tracker = createHotSetTracker({
    coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES,
    requireTextDocumentsHot: true,
  });
  const smallArtifact = sha256("small-explicit-threshold-artifact");
  const textArtifact = sha256("text-explicit-hot-artifact");
  const largeRetiredRaw = sha256("large-retired-raw");
  tracker.observeEvent(makeTaskCreatedEvent(1, "task_compat"));
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-hotset-compat",
      revision: 2,
      changes: [
        {
          path: "tasks/task_compat-slug/artifacts/small.bin",
          sha256: smallArtifact,
          size: 128,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        {
          path: "tasks/task_compat-slug/artifacts/text.md",
          sha256: textArtifact,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 1,
          policyId: DOC_POLICY_ID,
        },
        {
          path: "tasks/task_compat-slug/artifacts/large-raw.bin",
          sha256: largeRetiredRaw,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 1,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
      ],
    }),
  );
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-hotset-compat",
      revision: 3,
      changes: [
        {
          path: "tasks/task_compat-slug/artifacts/small.bin",
          baseBlobSha256: smallArtifact,
          retire: true,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        {
          path: "tasks/task_compat-slug/artifacts/text.md",
          baseBlobSha256: textArtifact,
          retire: true,
          policyId: DOC_POLICY_ID,
        },
        {
          path: "tasks/task_compat-slug/artifacts/large-raw.bin",
          baseBlobSha256: largeRetiredRaw,
          retire: true,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
      ],
    }),
  );
  tracker.observeEvent(makeTaskCompletedEvent(4, "task_compat"));

  const byHash = new Map(tracker.finalize().entries.map((entry) => [entry.sha256, entry.tier]));
  assert.equal(byHash.get(smallArtifact), "hot");
  assert.equal(byHash.get(textArtifact), "hot");
  assert.equal(byHash.get(largeRetiredRaw), "cold");
});

test("terminal task history under 64 KiB is cold; live heads and shared hot refs stay hot", () => {
  const tracker = createHotSetTracker();
  const liveDonePlan = sha256("live-done-plan");
  const supersededDonePlan = sha256("superseded-done-plan");
  const supersededCloseout = sha256("superseded-closeout");
  const liveDoneLog = sha256("live-done-log");
  const sharedWithFact = sha256("shared-with-fact");
  const activePlan = sha256("active-plan");
  const smallRuntime = sha256("small-runtime");
  const decisionBody = sha256("decision-body");
  const small = 2_048;

  tracker.observeEvent(makeTaskCreatedEvent(1, "task_hist"));
  tracker.observeEvent(makeTaskCreatedEvent(2, "task_open"));
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-tier",
      revision: 3,
      changes: [
        { path: "tasks/task_hist-slug/task_plan.md", sha256: supersededDonePlan, size: small },
        {
          path: "tasks/task_hist-slug/closeout.md",
          sha256: supersededCloseout,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES - 1,
        },
        { path: "tasks/task_open-slug/task_plan.md", sha256: activePlan, size: small },
        { path: "decisions/dec_keep.md", sha256: decisionBody, size: small },
      ],
    }),
  );
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-tier",
      revision: 4,
      changes: [
        {
          path: "tasks/task_hist-slug/task_plan.md",
          baseBlobSha256: supersededDonePlan,
          sha256: liveDonePlan,
          size: small,
        },
        {
          path: "tasks/task_hist-slug/closeout.md",
          baseBlobSha256: supersededCloseout,
          sha256: sha256("live-closeout"),
          size: 128,
        },
        {
          path: "tasks/task_hist-slug/artifacts/run.log",
          sha256: liveDoneLog,
          size: 900,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        { path: "facts/fact_shared.md", sha256: sharedWithFact, size: small },
        { path: "tasks/task_hist-slug/artifacts/shared.bin", sha256: sharedWithFact, size: small },
      ],
    }),
  );
  tracker.observeEvent({
    schema: "agent-runtime-event/v1",
    eventId: "ev_rt_small",
    workspaceRevision: 5,
    opId: "op_rt_small",
    type: "runtime_session_outcome_observed",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.800Z",
    payload: {
      taskId: "task_hist",
      runtimeSessionId: "runtime_hist",
      outcome: "succeeded",
      result: { sha256: smallRuntime, size: 4_096, mediaType: "text/plain" },
    },
  } as unknown as PersistedCanonicalEventV1);
  tracker.observeEvent(makeTaskCompletedEvent(6, "task_hist"));

  const result = tracker.finalize();
  const byHash = new Map(result.entries.map((entry) => [entry.sha256, entry.tier]));
  assert.equal(byHash.get(supersededDonePlan), "cold", "superseded terminal task_plan under 64 KiB is cold");
  assert.equal(byHash.get(supersededCloseout), "cold", "superseded terminal closeout under 64 KiB is cold");
  assert.equal(byHash.get(smallRuntime), "cold", "terminal runtime payload under 64 KiB is cold");
  assert.equal(byHash.get(liveDonePlan), "hot", "live document_head of a terminal task stays hot");
  assert.equal(byHash.get(sha256("live-closeout")), "hot");
  assert.equal(byHash.get(liveDoneLog), "hot", "current terminal-task log head stays hot");
  assert.equal(byHash.get(activePlan), "hot", "active task history stays hot");
  assert.equal(byHash.get(sharedWithFact), "hot", "hot wins: fact reference is not downgraded");
  assert.equal(byHash.get(decisionBody), "hot", "shared ledger documents stay hot");
  assert.equal(result.coldCount, 3);
  assert.equal(result.hotCount, 6);
});

test("startBaseBackup produces zstd fleet-basebackup/v4 archives with hot/cold split metadata and preserves v3", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-bb-v4-storage-"));
  t.after(() => removeTempRepository(root));

  const repoId = "repo-v4";
  const repoRoot = path.join(root, "repo");
  const ledgerPath = path.join(repoRoot, ".harness", "store", "generations", "3", "ledger.sqlite");
  const projectionPath = path.join(repoRoot, ".harness", "cache", "task.sqlite");
  const store = openSqliteEventStore({ repoId, databasePath: ledgerPath, generation: 3 });
  const hotBytes = Buffer.from("# Hot Plan\n", "utf8");
  const coldBytes = Buffer.from(
    `# Large Historical Artifact Report\n${"x".repeat(COLD_BLOB_SIZE_THRESHOLD_BYTES + 16_384)}\n`,
    "utf8",
  );
  const hotSha = sha256(hotBytes);
  const coldSha = sha256(coldBytes);
  const fence = { repoId, holder: "primary", epoch: 1 };
  try {
    store.appendCommand({
      fence,
      intent: { opId: "op_create_1", intentDigest: `sha256:${sha256("op_create_1")}`, summary: "create task" },
      events: [makeTaskCreatedEvent(1, "task_archived01", "op_create_1") as never],
    });
    store.appendCommand({
      fence,
      intent: { opId: "op_doc_2", intentDigest: `sha256:${sha256("op_doc_2")}`, summary: "write docs" },
      events: [
        makeDocEvent({
          repoId,
          revision: 2,
          opId: "op_doc_2",
          changes: [
            {
              path: "tasks/task_archived01-archived/task_plan.md",
              sha256: hotSha,
              size: hotBytes.length,
              mediaType: "text/markdown",
            },
            {
              path: "tasks/task_archived01-archived/artifacts/large-report.md",
              sha256: coldSha,
              size: coldBytes.length,
              mediaType: "text/markdown",
            },
          ],
        }) as never,
      ],
      blobs: [
        { sha256: hotSha, size: hotBytes.length, mediaType: "text/markdown", body: hotBytes },
        { sha256: coldSha, size: coldBytes.length, mediaType: "text/markdown", body: coldBytes },
      ],
    });
    store.appendCommand({
      fence,
      intent: {
        opId: "op_retire_3",
        intentDigest: `sha256:${sha256("op_retire_3")}`,
        summary: "retire historical artifact",
      },
      events: [
        makeDocEvent({
          repoId,
          revision: 3,
          opId: "op_retire_3",
          changes: [
            {
              path: "tasks/task_archived01-archived/artifacts/large-report.md",
              baseBlobSha256: coldSha,
              retire: true,
            },
          ],
        }) as never,
      ],
    });
    store.appendCommand({
      fence,
      intent: { opId: "op_done_4", intentDigest: `sha256:${sha256("op_done_4")}`, summary: "complete task" },
      events: [makeTaskCompletedEvent(4, "task_archived01", "op_done_4") as never],
    });
  } finally {
    store.close();
  }

  const projection = openReplicaProjection({
    repoId,
    rootDir: repoRoot,
    ledgerPath,
    projectionPath,
    generation: 3,
  });
  try {
    await projection.projection.catchUpAsync!();
  } finally {
    projection.close();
  }

  // v4 zstd split backup
  const v4Dir = path.join(root, "backup-v4");
  mkdirSync(v4Dir, { recursive: true });
  const v4Started = await startBaseBackup({
    ledgerPath,
    projectionPath,
    directory: v4Dir,
    mode: "split",
    format: "v4",
  });
  assert.equal(v4Started.metadata.schema, "fleet-basebackup/v4");
  const v4Archive = await v4Started.complete;
  assert.equal(path.basename(v4Archive.file), "base.tar.zst");
  assert.equal(v4Archive.hotObjectCount, 1);
  assert.equal(v4Archive.coldObjectCount, 1);
  assert.deepEqual(
    v4Archive.objects?.map((o) => ({ sha256: o.sha256, tier: o.tier })),
    [
      { sha256: hotSha, tier: "hot" },
      { sha256: coldSha, tier: "cold" },
    ],
  );
  // Verify native zstd decompression unpacks backup.json cleanly.
  const unpackedDir = path.join(root, "unpacked-v4");
  mkdirSync(unpackedDir, { recursive: true });
  await pipeline(createReadStream(v4Archive.file), createZstdDecompress(), async (tarStream) => {
    const iterator = tarStream[Symbol.asyncIterator]();
    await tar.extract({
      cwd: unpackedDir,
      input: {
        [Symbol.asyncIterator]: () => ({
          next: () => iterator.next(),
          return: async () => ({ value: undefined, done: true }),
        }),
      },
    });
    for (;;) {
      const trailing = await iterator.next();
      if (trailing.done) break;
    }
  });
  const parsedMeta = JSON.parse(readFileSync(path.join(unpackedDir, "backup.json"), "utf8"));
  assert.equal(parsedMeta.schema, "fleet-basebackup/v4");

  // v3 gzip split backup backward compatibility
  const v3Dir = path.join(root, "backup-v3");
  mkdirSync(v3Dir, { recursive: true });
  const v3Started = await startBaseBackup({
    ledgerPath,
    projectionPath,
    directory: v3Dir,
    mode: "split",
    format: "v3",
  });
  assert.equal(v3Started.metadata.schema, "fleet-basebackup/v3");
  const v3Archive = await v3Started.complete;
  assert.equal(path.basename(v3Archive.file), "base.tar.gz");
  assert.equal(
    v3Archive.objects?.every((o) => o.tier === undefined),
    true,
  );
});

test("PG streaming NDJSON basebackup exports chunked batches without whole-snapshot JSON.stringify and hydrates cleanly", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-pg-ndjson-"));
  t.after(() => removeTempRepository(root));

  const repoId = "repo-pg";
  const hotBody = Buffer.from("# Hot PG Doc\n", "utf8");
  const coldBody = Buffer.from(`# Cold PG Artifact\n${"y".repeat(COLD_BLOB_SIZE_THRESHOLD_BYTES + 4096)}\n`, "utf8");
  const hotSha = sha256(hotBody);
  const coldSha = sha256(coldBody);

  // Build 2,050 events so batch size 1000 executes 3 paginated SQL queries.
  const totalEvents = 2050;
  const eventRows: Array<{
    revision: string;
    op_id: string;
    event_json: string;
    occurred_at: string;
    recorded_at: string;
    event_digest: `sha256:${string}`;
  }> = [];
  const outcomeRows: Array<{
    op_id: string;
    replication_sequence: string;
    status: "accepted_durable";
    first_revision: string;
    last_revision: string;
    intent_digest: `sha256:${string}`;
    intent_summary: string;
    rejection_code: null;
    recorded_at: string;
    member_op_ids: string[];
  }> = [];

  for (let rev = 1; rev <= totalEvents; rev += 1) {
    const opId = `op_pg_${rev}`;
    const event =
      rev === 1
        ? makeTaskCreatedEvent(rev, "task_pg_arch", opId)
        : rev === 2
          ? makeDocEvent({
              repoId,
              revision: rev,
              opId,
              changes: [
                {
                  path: "tasks/task_pg_arch-pg/task_plan.md",
                  sha256: hotSha,
                  size: hotBody.length,
                  mediaType: "text/markdown",
                },
                {
                  path: "tasks/task_pg_arch-pg/artifacts/cold-pg.bin",
                  sha256: coldSha,
                  size: coldBody.length,
                  policyId: RAW_ARTIFACT_POLICY_ID,
                  mediaType: RAW_ARTIFACT_MEDIA_TYPE,
                },
              ],
            })
          : rev === 3
            ? makeDocEvent({
                repoId,
                revision: rev,
                opId,
                changes: [
                  {
                    path: "tasks/task_pg_arch-pg/artifacts/cold-pg.bin",
                    baseBlobSha256: coldSha,
                    retire: true,
                    policyId: RAW_ARTIFACT_POLICY_ID,
                  },
                ],
              })
            : rev === totalEvents
              ? makeTaskCompletedEvent(rev, "task_pg_arch", opId)
              : makeTaskCreatedEvent(rev, `task_extra_${rev}`, opId);
    const eventJson = serializePersistedCanonicalEvent(event);
    eventRows.push({
      revision: String(rev),
      op_id: opId,
      event_json: eventJson,
      occurred_at: "2026-11-28T00:00:00.000Z",
      recorded_at: "2026-11-28T00:00:00.000Z",
      event_digest: `sha256:${sha256(eventJson)}`,
    });
    outcomeRows.push({
      op_id: opId,
      replication_sequence: String(rev),
      status: "accepted_durable",
      first_revision: String(rev),
      last_revision: String(rev),
      intent_digest: `sha256:${sha256(opId)}`,
      intent_summary: `summary ${rev}`,
      rejection_code: null,
      recorded_at: "2026-11-28T00:00:00.000Z",
      member_op_ids: [opId],
    });
  }

  let eventQueryPages = 0;
  let outcomeQueryPages = 0;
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
              revision: String(totalEvents),
              replication_history: "pg-hist-1",
              readers: [],
              policy_epoch: "0",
              max_seq: String(totalEvents),
              wm_history: "pg-hist-1",
              wm_rev: String(totalEvents),
              wm_seq: String(totalEvents),
              can_write: false,
            },
          ],
        };
      }
      if (sql.includes("SELECT writer_holder_id,writer_epoch FROM ha_repo_heads")) {
        return { rows: [{ writer_holder_id: "pg-primary", writer_epoch: "7" }] };
      }
      if (sql.includes("FROM ha_events")) {
        eventQueryPages += 1;
        const after = Number(params[3]);
        const through = Number(params[4]);
        const limit = Number(params[5]);
        return {
          rows: eventRows.filter((r) => Number(r.revision) > after && Number(r.revision) <= through).slice(0, limit),
        };
      }
      if (sql.includes("FROM ha_command_outcomes")) {
        outcomeQueryPages += 1;
        const afterSequence = Number(params[3]);
        const throughSequence = Number(params[4]);
        const limit = Number(params[5]);
        const hasCompositeCursor = params.length >= 9;
        const cursorNullRev = hasCompositeCursor ? Boolean(params[6]) : false;
        const cursorFirstRev = hasCompositeCursor ? Number(params[7]) : 0;
        const cursorOpId = hasCompositeCursor ? String(params[8]) : "";
        return {
          rows: outcomeRows
            .filter((row) => {
              const sequence = Number(row.replication_sequence);
              if (sequence > throughSequence) return false;
              if (sequence > afterSequence) return true;
              if (!hasCompositeCursor || sequence !== afterSequence) return false;
              const rowNullRev = row.first_revision === null;
              if (rowNullRev !== cursorNullRev) return rowNullRev > cursorNullRev;
              const rowFirstRev = row.first_revision === null ? 0 : Number(row.first_revision);
              if (rowFirstRev !== cursorFirstRev) return rowFirstRev > cursorFirstRev;
              return row.op_id > cursorOpId;
            })
            .slice(0, limit),
        };
      }
      if (sql.includes("FROM ha_content_blobs")) {
        const wanted = new Set(params[2] as string[]);
        const all = [
          { sha256: hotSha, size: hotBody.length, body: hotBody },
          { sha256: coldSha, size: coldBody.length, body: coldBody },
        ];
        return { rows: all.filter((row) => wanted.has(row.sha256)) };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const mockPool = { connect: async () => mockClient } as unknown as import("pg").Pool;

  const outDir = path.join(root, "pg-out");
  let pinnedMeta: unknown = null;
  const metadata = await prepareSqlBaseBackup(
    {
      repoId,
      directory: outDir,
      mode: "split",
      format: "v4",
      storage: {
        backend: "postgres",
        connectionString: "postgres://unused",
        authorityConnectionString: "postgres://unused",
        scope: { tenantId: "tenant-test", projectId: "project-test", policyEpoch: 0 },
      },
    },
    (m) => {
      pinnedMeta = m;
    },
    mockPool,
  );
  assert.ok(pinnedMeta);
  assert.equal(metadata.schema, "fleet-basebackup/v4");
  assert.equal(eventQueryPages, 3, "PG export must stream events in bounded SQL batches");
  assert.equal(outcomeQueryPages, 3, "PG export must stream outcomes in bounded SQL batches");

  const payloadDir = path.join(outDir, "payload");
  const generationDir = path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3");
  assert.equal(existsSync(path.join(generationDir, "canonical-seed.ndjson")), false);
  assert.equal(existsSync(path.join(generationDir, "canonical-seed.json")), false);
  assert.equal(existsSync(path.join(generationDir, "ledger.sqlite")), true);
  assert.equal(existsSync(path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite")), true);
  for (const sidecar of ["ledger.sqlite-wal", "ledger.sqlite-shm"]) {
    assert.equal(existsSync(path.join(generationDir, sidecar)), false);
  }
  for (const sidecar of ["task.sqlite-wal", "task.sqlite-shm"]) {
    assert.equal(existsSync(path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", sidecar)), false);
  }
  const objects = JSON.parse(readFileSync(path.join(payloadDir, "objects.json"), "utf8")) as Array<{
    sha256: string;
    tier: string;
  }>;
  assert.deepEqual(
    objects.map((o) => ({ sha256: o.sha256, tier: o.tier })),
    [
      { sha256: hotSha, tier: "hot" },
      { sha256: coldSha, tier: "cold" },
    ],
  );

  // Hydrate 3-event NDJSON seed with ONLY hot blob on disk (cold blob deferred) to verify streaming hydration!
  const hydrateDir = path.join(root, "hydrate-v4");
  const hydrateStoreDir = path.join(hydrateDir, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3");
  mkdirSync(path.join(hydrateStoreDir, "objects", "sha256", hotSha.slice(0, 2)), { recursive: true });
  writeFileSync(path.join(hydrateStoreDir, "objects", "sha256", hotSha.slice(0, 2), hotSha.slice(2)), hotBody);
  const completedAt3 = makeTaskCompletedEvent(3, "task_pg_arch", "op_pg_done3");
  const completedAt3Json = serializePersistedCanonicalEvent(completedAt3);
  const seedRow = (row: (typeof eventRows)[number]) => ({
    revision: Number(row.revision),
    opId: row.op_id,
    eventJson: row.event_json,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    digest: row.event_digest,
  });
  const seedOutcome = (row: (typeof outcomeRows)[number]) => ({
    opId: row.op_id,
    status: row.status,
    firstRevision: Number(row.first_revision),
    lastRevision: Number(row.last_revision),
    intentDigest: row.intent_digest,
    summary: row.intent_summary,
    rejectionCode: row.rejection_code,
    recordedAt: row.recorded_at,
    memberOpIds: row.member_op_ids,
  });
  const smallSeedLines = [
    JSON.stringify({
      kind: "header",
      schema: "canonical-seed-ndjson/v1",
      writer: { repoId, holder: "pg-primary", epoch: 7 },
    }),
    JSON.stringify({ kind: "event", row: seedRow(eventRows[0]!) }),
    JSON.stringify({ kind: "event", row: seedRow(eventRows[1]!) }),
    JSON.stringify({
      kind: "event",
      row: {
        revision: 3,
        opId: "op_pg_done3",
        eventJson: completedAt3Json,
        occurredAt: "2026-11-28T00:00:02.000Z",
        recordedAt: "2026-11-28T00:00:02.000Z",
        digest: `sha256:${sha256(completedAt3Json)}`,
      },
    }),
    JSON.stringify({ kind: "outcome", row: seedOutcome(outcomeRows[0]!) }),
    JSON.stringify({ kind: "outcome", row: seedOutcome(outcomeRows[1]!) }),
    JSON.stringify({
      kind: "outcome",
      row: {
        opId: "op_pg_done3",
        status: "accepted_durable",
        firstRevision: 3,
        lastRevision: 3,
        intentDigest: `sha256:${sha256("op_pg_done3")}`,
        summary: "done",
        rejectionCode: null,
        recordedAt: "2026-11-28T00:00:02.000Z",
        memberOpIds: ["op_pg_done3"],
      },
    }),
  ];
  writeFileSync(path.join(hydrateStoreDir, "canonical-seed.ndjson"), `${smallSeedLines.join("\n")}\n`);
  await hydrateReplicaSeed(hydrateDir, {
    ...metadata,
    position: { history: "pg-hist-1", sequence: 3, revision: 3 },
  });
  assert.equal(existsSync(path.join(hydrateStoreDir, "ledger.sqlite")), true);
  assert.equal(existsSync(path.join(hydrateStoreDir, "canonical-seed.ndjson")), false);
});

test("createHotSetTracker matches longest hyphenated task prefix and preserves lazy coldTaskId semantics", () => {
  const tracker = createHotSetTracker();
  const longestMatchDone = sha256("longest-match-done");
  const middleMatchActive = sha256("middle-match-active");
  const shortestMatchDone = sha256("shortest-match-done");
  const exactActiveMatch = sha256("exact-active-match");
  const exactDoneMatch = sha256("exact-done-match");
  const multiDoneShared = sha256("multi-done-shared");
  const multiMixedShared = sha256("multi-mixed-shared");
  const tripleDoneShared = sha256("triple-done-shared");
  const pinnedHotAfterCold = sha256("pinned-hot-after-cold");
  const unknownPrefixFallback = sha256("unknown-prefix-fallback");

  // Register overlapping hyphenated task IDs:
  // task_x (done), task_x-sub (active), task_x-sub-slug (done), task_other (done), task_active2 (active).
  tracker.observeEvent(makeTaskCreatedEvent(1, "task_x"));
  tracker.observeEvent(makeTaskCreatedEvent(2, "task_x-sub"));
  tracker.observeEvent(makeTaskCreatedEvent(3, "task_x-sub-slug"));
  tracker.observeEvent(makeTaskCreatedEvent(4, "task_other"));
  tracker.observeEvent(makeTaskCreatedEvent(5, "task_active2"));

  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-prefix",
      revision: 6,
      changes: [
        // Longest prefix is task_x-sub-slug (done), not task_x-sub (active).
        { path: "tasks/task_x-sub-slug-extra/artifacts/a.bin", sha256: longestMatchDone, size: 1024 },
        // Longest prefix is task_x-sub (active), not task_x (done).
        { path: "tasks/task_x-sub-other/artifacts/b.bin", sha256: middleMatchActive, size: 1024 },
        // Matches task_x (done).
        { path: "tasks/task_x-unrelated/artifacts/c.bin", sha256: shortestMatchDone, size: 1024 },
        // Exact folder === taskId matches.
        { path: "tasks/task_x-sub/artifacts/exact-active.bin", sha256: exactActiveMatch, size: 1024 },
        { path: "tasks/task_x-sub-slug/artifacts/exact-done.bin", sha256: exactDoneMatch, size: 1024 },
        // Shared across two terminal tasks -> lazy string -> Set<string>, both terminal -> cold.
        { path: "tasks/task_x-slug/artifacts/shared-done.bin", sha256: multiDoneShared, size: 1024 },
        { path: "tasks/task_other-slug/artifacts/shared-done.bin", sha256: multiDoneShared, size: 1024 },
        // Shared across terminal + active tasks -> lazy string -> Set<string>, mixed -> hot.
        { path: "tasks/task_x-slug/artifacts/shared-mixed.bin", sha256: multiMixedShared, size: 1024 },
        { path: "tasks/task_active2-slug/artifacts/shared-mixed.bin", sha256: multiMixedShared, size: 1024 },
        // Shared across three terminal tasks -> Set<string>.add() path -> cold.
        { path: "tasks/task_x-slug/artifacts/triple.bin", sha256: tripleDoneShared, size: 1024 },
        { path: "tasks/task_x-sub-slug-extra/artifacts/triple.bin", sha256: tripleDoneShared, size: 1024 },
        { path: "tasks/task_other-slug/artifacts/triple.bin", sha256: tripleDoneShared, size: 1024 },
        // First claimed as cold-eligible by task_x, then pinned hot by shared ledger doc -> stays hot.
        { path: "tasks/task_x-slug/artifacts/pinned.bin", sha256: pinnedHotAfterCold, size: 1024 },
        // Unknown task folder falls back to TASK_ID_PREFIX_RE (status unknown -> hot).
        { path: "tasks/task_unknown99-slug/artifacts/u.bin", sha256: unknownPrefixFallback, size: 1024 },
      ],
    }),
  );
  // Pin pinnedHotAfterCold via a shared ledger fact document in a later event, then retire everything.
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-prefix",
      revision: 7,
      changes: [{ path: "facts/F-PINNED.md", sha256: pinnedHotAfterCold, size: 1024 }],
    }),
  );
  tracker.observeEvent(
    makeDocEvent({
      repoId: "repo-prefix",
      revision: 8,
      changes: [
        { path: "tasks/task_x-sub-slug-extra/artifacts/a.bin", baseBlobSha256: longestMatchDone, retire: true },
        { path: "tasks/task_x-sub-other/artifacts/b.bin", baseBlobSha256: middleMatchActive, retire: true },
        { path: "tasks/task_x-unrelated/artifacts/c.bin", baseBlobSha256: shortestMatchDone, retire: true },
        { path: "tasks/task_x-sub/artifacts/exact-active.bin", baseBlobSha256: exactActiveMatch, retire: true },
        { path: "tasks/task_x-sub-slug/artifacts/exact-done.bin", baseBlobSha256: exactDoneMatch, retire: true },
        { path: "tasks/task_x-slug/artifacts/shared-done.bin", baseBlobSha256: multiDoneShared, retire: true },
        { path: "tasks/task_other-slug/artifacts/shared-done.bin", baseBlobSha256: multiDoneShared, retire: true },
        { path: "tasks/task_x-slug/artifacts/shared-mixed.bin", baseBlobSha256: multiMixedShared, retire: true },
        { path: "tasks/task_active2-slug/artifacts/shared-mixed.bin", baseBlobSha256: multiMixedShared, retire: true },
        { path: "tasks/task_x-slug/artifacts/triple.bin", baseBlobSha256: tripleDoneShared, retire: true },
        { path: "tasks/task_x-sub-slug-extra/artifacts/triple.bin", baseBlobSha256: tripleDoneShared, retire: true },
        { path: "tasks/task_other-slug/artifacts/triple.bin", baseBlobSha256: tripleDoneShared, retire: true },
        { path: "tasks/task_x-slug/artifacts/pinned.bin", baseBlobSha256: pinnedHotAfterCold, retire: true },
        { path: "facts/F-PINNED.md", baseBlobSha256: pinnedHotAfterCold, retire: true },
        { path: "tasks/task_unknown99-slug/artifacts/u.bin", baseBlobSha256: unknownPrefixFallback, retire: true },
      ],
    }),
  );

  tracker.observeEvent(makeTaskCompletedEvent(9, "task_x"));
  tracker.observeEvent(makeTaskCompletedEvent(10, "task_x-sub-slug"));
  tracker.observeEvent(makeTaskCompletedEvent(11, "task_other"));

  const result = tracker.finalize();
  const byHash = new Map(result.entries.map((entry) => [entry.sha256, entry.tier]));
  assert.equal(byHash.get(longestMatchDone), "cold", "longest prefix task_x-sub-slug (done) wins over task_x-sub");
  assert.equal(byHash.get(middleMatchActive), "hot", "longest prefix task_x-sub (active) wins over task_x");
  assert.equal(byHash.get(shortestMatchDone), "cold", "prefix task_x (done) matches unrelated hyphen suffix");
  assert.equal(byHash.get(exactActiveMatch), "hot", "exact folder match resolves task_x-sub (active)");
  assert.equal(byHash.get(exactDoneMatch), "cold", "exact folder match resolves task_x-sub-slug (done)");
  assert.equal(byHash.get(multiDoneShared), "cold", "two terminal tasks sharing a retired blob stay cold");
  assert.equal(byHash.get(multiMixedShared), "hot", "terminal + active task sharing a retired blob stay hot");
  assert.equal(byHash.get(tripleDoneShared), "cold", "three terminal tasks sharing a retired blob stay cold");
  assert.equal(byHash.get(pinnedHotAfterCold), "hot", "shared ledger pin keeps blob hot after retirement");
  assert.equal(byHash.get(unknownPrefixFallback), "hot", "unknown task prefix stays hot");
  assert.equal(result.coldCount, 5);
  assert.equal(result.hotCount, 5);
});

function measureHotSetObserveWork(
  run: () => void,
  largeMapMinSize: number,
): {
  readonly mapScanCalls: number;
  readonly mapScanEntries: number;
  readonly largeMapScanCalls: number;
  readonly largeMapScanEntries: number;
  readonly mapLookupCalls: number;
  readonly stringStartsWithCalls: number;
} {
  let mapScanCalls = 0;
  let mapScanEntries = 0;
  let largeMapScanCalls = 0;
  let largeMapScanEntries = 0;
  let mapLookupCalls = 0;
  let stringStartsWithCalls = 0;

  const recordMapScan = (size: number) => {
    mapScanCalls += 1;
    mapScanEntries += size;
    if (size >= largeMapMinSize) {
      largeMapScanCalls += 1;
      largeMapScanEntries += size;
    }
  };

  const origKeys = Map.prototype.keys;
  const origEntries = Map.prototype.entries;
  const origValues = Map.prototype.values;
  const origForEach = Map.prototype.forEach;
  const origIterator = Map.prototype[Symbol.iterator];
  const origHas = Map.prototype.has;
  const origGet = Map.prototype.get;
  const origStartsWith = String.prototype.startsWith;

  Map.prototype.keys = function keys<K, V>(this: Map<K, V>) {
    recordMapScan(this.size);
    return origKeys.call(this) as MapIterator<K>;
  };
  Map.prototype.entries = function entries<K, V>(this: Map<K, V>) {
    recordMapScan(this.size);
    return origEntries.call(this) as MapIterator<[K, V]>;
  };
  Map.prototype.values = function values<K, V>(this: Map<K, V>) {
    recordMapScan(this.size);
    return origValues.call(this) as MapIterator<V>;
  };
  Map.prototype.forEach = function forEach<K, V>(
    this: Map<K, V>,
    callbackfn: (value: V, key: K, map: Map<K, V>) => void,
    thisArg?: unknown,
  ) {
    recordMapScan(this.size);
    return origForEach.call(this, callbackfn, thisArg);
  };
  Map.prototype[Symbol.iterator] = function iterator<K, V>(this: Map<K, V>) {
    recordMapScan(this.size);
    return origIterator.call(this) as MapIterator<[K, V]>;
  };
  Map.prototype.has = function has<K, V>(this: Map<K, V>, key: K) {
    mapLookupCalls += 1;
    return origHas.call(this, key);
  };
  Map.prototype.get = function get<K, V>(this: Map<K, V>, key: K) {
    mapLookupCalls += 1;
    return origGet.call(this, key) as V | undefined;
  };
  String.prototype.startsWith = function startsWith(this: string, searchString: string, position?: number) {
    stringStartsWithCalls += 1;
    return origStartsWith.call(this, searchString, position);
  };

  try {
    run();
  } finally {
    Map.prototype.keys = origKeys;
    Map.prototype.entries = origEntries;
    Map.prototype.values = origValues;
    Map.prototype.forEach = origForEach;
    Map.prototype[Symbol.iterator] = origIterator;
    Map.prototype.has = origHas;
    Map.prototype.get = origGet;
    String.prototype.startsWith = origStartsWith;
  }

  return {
    mapScanCalls,
    mapScanEntries,
    largeMapScanCalls,
    largeMapScanEntries,
    mapLookupCalls,
    stringStartsWithCalls,
  };
}

test("createHotSetTracker scales linearly for 5,000 tasks and 20,000 hyphenated task-folder claims", (t) => {
  const tracker = createHotSetTracker();
  const taskCount = 5_000;
  const claimCount = 20_000;
  let revision = 0;

  // Seed 5,000 known tasks including overlapping hyphenated IDs (task_x, task_x-sub, task_x-sub-slug).
  const overlapping = ["task_x", "task_x-sub", "task_x-sub-slug"] as const;
  for (const id of overlapping) {
    tracker.observeEvent(makeTaskCreatedEvent(++revision, id));
  }
  for (let i = overlapping.length; i < taskCount; i += 1) {
    tracker.observeEvent(makeTaskCreatedEvent(++revision, `task_scale_${i}`));
  }
  tracker.observeEvent(makeTaskCompletedEvent(++revision, "task_x"));
  tracker.observeEvent(makeTaskCompletedEvent(++revision, "task_x-sub-slug"));
  for (let i = overlapping.length; i < taskCount; i += 2) {
    tracker.observeEvent(makeTaskCompletedEvent(++revision, `task_scale_${i}`));
  }

  // Build 20,000 task-folder claims with no event.taskId so extractTaskIdFromFolder runs on every claim.
  const batchSize = 50;
  const probeDone = sha256("scale-probe-task_x-sub-slug");
  const probeActive = sha256("scale-probe-task_x-sub");
  const probeRootDone = sha256("scale-probe-task_x");
  const docEvents: PersistedCanonicalEventV1[] = [];
  for (let offset = 0; offset < claimCount; offset += batchSize) {
    const changes: Array<{
      readonly path: string;
      readonly sha256: string;
      readonly size: number;
      readonly policyId: string;
    }> = [];
    for (let j = 0; j < batchSize && offset + j < claimCount; j += 1) {
      const idx = offset + j;
      if (idx === 0) {
        changes.push({
          path: "tasks/task_x-sub-slug-perf/artifacts/p0.bin",
          sha256: probeDone,
          size: 512,
          policyId: RAW_ARTIFACT_POLICY_ID,
        });
      } else if (idx === 1) {
        changes.push({
          path: "tasks/task_x-sub-perf/artifacts/p1.bin",
          sha256: probeActive,
          size: 512,
          policyId: RAW_ARTIFACT_POLICY_ID,
        });
      } else if (idx === 2) {
        changes.push({
          path: "tasks/task_x-perf/artifacts/p2.bin",
          sha256: probeRootDone,
          size: 512,
          policyId: RAW_ARTIFACT_POLICY_ID,
        });
      } else {
        const ownerIndex = overlapping.length + (idx % (taskCount - overlapping.length));
        const hex = idx.toString(16).padStart(64, "0");
        changes.push({
          path: `tasks/task_scale_${ownerIndex}-slug-part-extra/artifacts/item_${idx}.bin`,
          sha256: hex,
          size: 256,
          policyId: RAW_ARTIFACT_POLICY_ID,
        });
      }
    }
    docEvents.push(makeDocEvent({ repoId: "repo-scale", revision: ++revision, changes }));
  }
  const retireEvent = makeDocEvent({
    repoId: "repo-scale",
    revision: ++revision,
    changes: [
      { path: "tasks/task_x-sub-slug-perf/artifacts/p0.bin", baseBlobSha256: probeDone, retire: true },
      { path: "tasks/task_x-sub-perf/artifacts/p1.bin", baseBlobSha256: probeActive, retire: true },
      { path: "tasks/task_x-perf/artifacts/p2.bin", baseBlobSha256: probeRootDone, retire: true },
    ],
  });

  // Deterministic PR-active complexity gate (never skipped on pull_request / merge_group):
  // Prove that observing 200 hyphenated task-folder claims against 5,000 known tasks performs
  // zero full-map scans and O(dashes) lookups/prefix checks rather than O(E * T).
  const probeClaimCount = 200;
  const probeEvents: PersistedCanonicalEventV1[] = [];
  for (let offset = 0; offset < probeClaimCount; offset += batchSize) {
    const changes: Array<{
      readonly path: string;
      readonly sha256: string;
      readonly size: number;
      readonly policyId: string;
    }> = [];
    for (let j = 0; j < batchSize && offset + j < probeClaimCount; j += 1) {
      const idx = offset + j;
      const ownerIndex = overlapping.length + (idx % (taskCount - overlapping.length));
      const hex = `f${idx.toString(16).padStart(63, "0")}`;
      changes.push({
        path: `tasks/task_scale_${ownerIndex}-probe-part-extra/artifacts/probe_${idx}.bin`,
        sha256: hex,
        size: 256,
        policyId: RAW_ARTIFACT_POLICY_ID,
      });
    }
    probeEvents.push(makeDocEvent({ repoId: "repo-scale", revision: ++revision, changes }));
  }
  const probeWork = measureHotSetObserveWork(() => {
    for (const event of probeEvents) tracker.observeEvent(event);
  }, taskCount);
  t.diagnostic(
    `hotset deterministic work (${taskCount} tasks, ${probeClaimCount} claims): largeMapScanCalls=${probeWork.largeMapScanCalls} largeMapScanEntries=${probeWork.largeMapScanEntries} mapScanEntries=${probeWork.mapScanEntries} mapLookups=${probeWork.mapLookupCalls} startsWith=${probeWork.stringStartsWithCalls}`,
  );
  assert.equal(
    probeWork.largeMapScanCalls,
    0,
    `observeEvent must not linearly scan knownTaskIds (saw ${probeWork.largeMapScanEntries} entries across ${probeWork.largeMapScanCalls} scans of maps >= ${taskCount})`,
  );
  assert.ok(
    probeWork.mapScanEntries <= probeClaimCount * 4,
    `total Map scan entries must stay O(E) independent of ${taskCount} tasks (saw ${probeWork.mapScanEntries} for ${probeClaimCount} claims)`,
  );
  assert.ok(
    probeWork.mapLookupCalls >= probeClaimCount * 3,
    `expected O(dashes) Map lookups on ${probeClaimCount} claims, saw ${probeWork.mapLookupCalls}`,
  );
  assert.ok(
    probeWork.mapLookupCalls <= probeClaimCount * 16,
    `Map lookup count must stay O(dashes) independent of ${taskCount} tasks (saw ${probeWork.mapLookupCalls} for ${probeClaimCount} claims)`,
  );
  assert.ok(
    probeWork.stringStartsWithCalls <= probeClaimCount * 4,
    `String.startsWith count must stay O(1) per claim independent of ${taskCount} tasks (saw ${probeWork.stringStartsWithCalls} for ${probeClaimCount} claims)`,
  );

  // Uninstrumented wall-clock scale measurement for all 20,000 claims + finalize.
  const startedAt = performance.now();
  for (const event of docEvents) tracker.observeEvent(event);
  tracker.observeEvent(retireEvent);
  const result = tracker.finalize();
  const elapsedMs = performance.now() - startedAt;
  t.diagnostic(`hotset scale (${taskCount} tasks, ${claimCount} claims): ${elapsedMs.toFixed(1)}ms`);

  // O(E * T) linear scan takes ~10-20s+ here; O(E * dashes) finishes in a few hundred milliseconds.
  assertPerformanceBudget(
    elapsedMs,
    3_000,
    `hotset tracking for ${taskCount} tasks / ${claimCount} claims took ${elapsedMs.toFixed(1)}ms (budget < 3000ms)`,
    false,
    true,
  );
  assert.equal(result.entries.length, claimCount + probeClaimCount);
  const byHash = new Map(result.entries.map((entry) => [entry.sha256, entry.tier]));
  assert.equal(byHash.get(probeDone), "cold");
  assert.equal(byHash.get(probeActive), "hot");
  assert.equal(byHash.get(probeRootDone), "cold");
});
