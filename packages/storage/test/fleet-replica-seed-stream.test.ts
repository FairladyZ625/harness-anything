// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { serializePersistedCanonicalEvent, type PersistedCanonicalEventV1 } from "@harness-anything/kernel";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { DOC_CODEC_ID, DOC_POLICY_ID } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { canonicalEventContentClaims } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import type { BaseBackupMetadata } from "../src/fleet-basebackup.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../src/fleet-basebackup-layout.ts";
import { hydrateReplicaSeed } from "../src/fleet-replica-seed.ts";
import { taskProjectionSchemaVersion } from "../src/projection/projection-schema.ts";
import { openReplicaProjection } from "../src/replica-projection.ts";
import {
  openSqliteEventStore,
  type SqliteCommandOutcome,
  type SqliteEventRow,
  type SqliteWriterFence,
} from "../src/store/sqlite-event-store.ts";
import { sqliteDatabasePath } from "../src/store/sqlite-ledger-layout.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = {
  principal: { personId: "owner" },
  executor: { kind: "agent" as const, id: "codex" },
};
const writer: SqliteWriterFence = { repoId: "repo-seed-stream", holder: "center", epoch: 4 };
const history = "ab".repeat(16);

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function digest(value: string): `sha256:${string}` {
  return `sha256:${sha256Text(value)}`;
}

function makeTaskRecord(taskId: string) {
  return {
    schema: "task/v2" as const,
    taskId,
    title: `Task ${taskId}`,
    taskClass: "standard" as const,
    status: "planned" as const,
    graph: REPLAY_TASK_GRAPH,
    currentNode: "implementation",
    iteration: 0,
    createdBy: actor,
    completionGateIds: [],
    presetSnapshotDigest: null,
    pinned: false,
  };
}

function taskEvent(revision: number, taskId: string): string {
  const event = {
    schema: "task-event/v1",
    eventId: `ev_task_${revision}`,
    workspaceRevision: revision,
    opId: `op_task_${revision}`,
    taskId,
    type: "task_created",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:00.000Z",
    payload: { task: makeTaskRecord(taskId) },
  } as unknown as PersistedCanonicalEventV1;
  return serializePersistedCanonicalEvent(event);
}

function docEvent(input: {
  readonly revision: number;
  readonly changes: readonly { readonly path: string; readonly sha256: string; readonly size: number }[];
}): string {
  const opId = `op_doc_${input.revision}`;
  const event = {
    schema: "doc-event/v1",
    eventId: `ev_${opId}`,
    workspaceRevision: input.revision,
    opId,
    type: "documents_written",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.000Z",
    payload: {
      executionId: "exe_1",
      baseLedgerSha: { repoId: writer.repoId, revision: input.revision - 1, headDigest: `sha256:${"0".repeat(64)}` },
      changes: input.changes.map((change) => ({
        path: change.path,
        baseBlobSha256: null,
        policyId: DOC_POLICY_ID,
        candidate: { sha256: change.sha256, size: change.size, mediaType: "text/markdown" },
        regionProofs: [
          {
            regionId: "heading/shared",
            policyId: DOC_POLICY_ID,
            codecId: DOC_CODEC_ID,
            baseSha256: sha256(""),
            candidateSha256: change.sha256,
            insertBytes: change.size,
          },
        ],
      })),
    },
  } as unknown as PersistedCanonicalEventV1;
  return serializePersistedCanonicalEvent(event);
}

function futureEvent(revision: number): string {
  return serializePersistedCanonicalEvent(
    {
      schema: "task-event/v2",
      eventId: `ev_future_${revision}`,
      workspaceRevision: revision,
      opId: `op_future_${revision}`,
      taskId: "task_future",
      type: "task_created",
      actor,
      source: "local",
      occurredAt: "2026-11-28T00:00:04.000Z",
      payload: { task: makeTaskRecord("task_future"), note: "forward-field" },
    } as never,
    { allowUnknownForwardFields: true },
  );
}

function eventRow(revision: number, eventJson: string, recordedAt: string): SqliteEventRow {
  const parsed = JSON.parse(eventJson) as { opId: string };
  return {
    revision,
    opId: parsed.opId,
    eventJson,
    occurredAt: "2026-11-28T00:00:00.000Z",
    recordedAt,
    digest: digest(eventJson),
  };
}

function outcome(input: {
  readonly opId: string;
  readonly firstRevision: number | null;
  readonly lastRevision: number | null;
  readonly summary: string;
  readonly rejectionCode: string | null;
  readonly recordedAt: string;
  readonly memberOpIds: readonly string[];
}): SqliteCommandOutcome {
  return {
    opId: input.opId,
    status: input.rejectionCode ? "rejected" : "accepted_durable",
    firstRevision: input.firstRevision,
    lastRevision: input.lastRevision,
    intentDigest: digest(input.opId),
    summary: input.summary,
    rejectionCode: input.rejectionCode,
    recordedAt: input.recordedAt,
    memberOpIds: input.memberOpIds,
  };
}

function metadata(revision: number, sequence: number): BaseBackupMetadata {
  return {
    schema: "fleet-basebackup/v4",
    readerProfile: null,
    repoId: writer.repoId,
    position: { history, sequence, revision },
    ledgerGeneration: 3,
    projectionSchema: taskProjectionSchemaVersion,
  };
}

function generationDir(rootDir: string): string {
  return path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3");
}

function placeObject(storeDir: string, sha: string, body: Buffer): string {
  const file = path.join(storeDir, "objects", "sha256", sha.slice(0, 2), sha.slice(2));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  return file;
}

function writeNdjson(
  storeDir: string,
  events: readonly SqliteEventRow[],
  outcomes: readonly SqliteCommandOutcome[],
): void {
  const lines = [
    JSON.stringify({ kind: "header", schema: "canonical-seed-ndjson/v1", writer }),
    ...events.map((row) => JSON.stringify({ kind: "event", row })),
    ...outcomes.map((row) => JSON.stringify({ kind: "outcome", row })),
  ];
  writeFileSync(path.join(storeDir, "canonical-seed.ndjson"), `${lines.join("\n")}\n`);
}

function writeJson(
  storeDir: string,
  events: readonly SqliteEventRow[],
  outcomes: readonly SqliteCommandOutcome[],
): void {
  writeFileSync(path.join(storeDir, "canonical-seed.json"), JSON.stringify({ writer, events, outcomes }));
}

const snapshotSql = [
  "SELECT revision, op_id, event_json, digest, occurred_at, recorded_at FROM event ORDER BY revision",
  "SELECT op_id, status, first_revision, last_revision, intent_digest, intent_summary, rejection_code, recorded_at FROM command_outcome ORDER BY rowid",
  "SELECT repo_id, generation, revision FROM ledger_meta",
  "SELECT history, sequence FROM replication_state",
  "SELECT sequence, revision, outcome_op_id, writer_json FROM replication_log ORDER BY sequence",
  "SELECT repo_id, holder, epoch FROM writer_lease",
  "SELECT path, sha256, size, node_kind, revision FROM document_head ORDER BY path",
  "SELECT revision, ref, entity_id FROM event_query_entity ORDER BY revision, ref, entity_id",
  "SELECT entity_kind, entity_id, state_json, live, directory_json FROM entity_declaration_head ORDER BY entity_kind, entity_id",
  "SELECT revision FROM entity_declaration_meta",
  "SELECT pending_revision, pending_epoch, pending_holder, published_revision, published_commit_sha, updated_at FROM git_outbox",
  "SELECT revision FROM document_head_meta",
  "SELECT revision FROM event_query_meta",
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name",
];

function ledgerSnapshot(ledgerPath: string): string {
  const db = new DatabaseSync(sqliteDatabasePath(ledgerPath), { readOnly: true });
  try {
    return JSON.stringify(snapshotSql.map((sql) => db.prepare(sql).all()));
  } finally {
    db.close();
  }
}

function countRows(ledgerPath: string, table: string): number {
  const db = new DatabaseSync(sqliteDatabasePath(ledgerPath), { readOnly: true });
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

async function projectionWitness(
  rootDir: string,
): Promise<{ readonly digest: string | null; readonly watermark: number }> {
  const model = openReplicaProjection({
    repoId: writer.repoId,
    rootDir,
    ledgerPath: path.join(generationDir(rootDir), "ledger.sqlite"),
    projectionPath: path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
    generation: 3,
  });
  try {
    return { digest: model.projection.readStateDigest(), watermark: model.projection.readCut().watermark };
  } finally {
    model.close();
  }
}

async function appendReference(
  rootDir: string,
  events: readonly SqliteEventRow[],
  outcomes: readonly SqliteCommandOutcome[],
  position: BaseBackupMetadata,
): Promise<void> {
  const ledgerPath = path.join(generationDir(rootDir), "ledger.sqlite");
  const ledgerDir = path.dirname(ledgerPath);
  const deferred = new Map<string, number>();
  const importer = openSqliteEventStore({
    repoId: position.repoId,
    databasePath: ledgerPath,
    generation: 3,
    conversionSourceGeneration: 2,
    deferMissingObjects: true,
  });
  try {
    for (const row of outcomes) {
      const stored =
        typeof row.firstRevision === "number" && typeof row.lastRevision === "number"
          ? events.slice(row.firstRevision - 1, row.lastRevision)
          : [];
      const parsed = stored.map((event) => parseCanonicalEvent(event.eventJson, { allowUnknownForwardFields: true }));
      const claims = new Map(
        parsed.flatMap((event) =>
          canonicalEventContentClaims(event as never).map((claim) => [claim.sha256, claim] as const),
        ),
      );
      const blobs: { sha256: string; size: number; mediaType: string; body: Buffer }[] = [];
      for (const claim of claims.values()) {
        const objectFile = path.join(ledgerDir, "objects", "sha256", claim.sha256.slice(0, 2), claim.sha256.slice(2));
        if (!existsSync(objectFile)) {
          deferred.set(claim.sha256, claim.size);
          continue;
        }
        blobs.push({
          sha256: claim.sha256,
          size: claim.size,
          mediaType: "application/octet-stream",
          body: readFileSync(objectFile),
        });
      }
      importer.appendCommand(
        {
          fence: writer,
          intent: { opId: row.opId, intentDigest: row.intentDigest, summary: row.summary },
          events: parsed as never,
          rejectionCode: row.rejectionCode ?? undefined,
          blobs,
          historicalRecord: { recordedAt: row.recordedAt, eventRecordedAt: stored.map((event) => event.recordedAt) },
        },
        parsed.map((event) => serializePersistedCanonicalEvent(event, { allowUnknownForwardFields: true })),
      );
    }
  } finally {
    importer.close();
  }
  const database = new DatabaseSync(sqliteDatabasePath(ledgerPath));
  try {
    database.exec("BEGIN IMMEDIATE");
    database
      .prepare("UPDATE replication_state SET history=?,sequence=? WHERE singleton=1")
      .run(position.position.history, position.position.sequence);
    database.exec("DELETE FROM replication_log");
    database
      .prepare("INSERT INTO replication_log(sequence,revision,outcome_op_id,writer_json) VALUES(?,?,NULL,?)")
      .run(position.position.sequence, position.position.revision, JSON.stringify(writer));
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  const model = openReplicaProjection({
    repoId: position.repoId,
    rootDir,
    ledgerPath,
    projectionPath: path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
    generation: 3,
    ...(deferred.size > 0 ? { deferredColdBlobSizes: deferred } : {}),
  });
  try {
    await model.projection.catchUpAsync?.();
  } finally {
    model.close();
  }
}

function paritySeed(): { readonly events: SqliteEventRow[]; readonly outcomes: SqliteCommandOutcome[] } {
  const hotBody = Buffer.from("hello-hot");
  const coldBody = Buffer.from("cold");
  const hotSha = sha256(hotBody);
  const coldSha = sha256(coldBody);
  const events = [
    eventRow(1, taskEvent(1, "task_alpha"), "2026-11-28T00:00:01.100Z"),
    eventRow(2, taskEvent(2, "task_beta"), "2026-11-28T00:00:01.200Z"),
    eventRow(
      3,
      docEvent({
        revision: 3,
        changes: [
          { path: "tasks/task_alpha/plan.md", sha256: hotSha, size: hotBody.length },
          { path: "tasks/task_alpha/missing.md", sha256: coldSha, size: coldBody.length },
        ],
      }),
      "2026-11-28T00:00:04.100Z",
    ),
    eventRow(4, futureEvent(4), "2026-11-28T00:00:05.100Z"),
  ];
  const outcomes = [
    outcome({
      opId: "op_pair",
      firstRevision: 1,
      lastRevision: 2,
      summary: "two creates",
      rejectionCode: null,
      recordedAt: "2026-11-28T00:00:01.000Z",
      memberOpIds: ["op_task_1", "op_task_2"],
    }),
    outcome({
      opId: "op_reject",
      firstRevision: null,
      lastRevision: null,
      summary: "rejected",
      rejectionCode: "not_replicated",
      recordedAt: "2026-11-28T00:00:02.000Z",
      memberOpIds: [],
    }),
    outcome({
      opId: "op_empty",
      firstRevision: null,
      lastRevision: null,
      summary: "empty",
      rejectionCode: null,
      recordedAt: "2026-11-28T00:00:03.000Z",
      memberOpIds: [],
    }),
    outcome({
      opId: "op_doc_3",
      firstRevision: 3,
      lastRevision: 3,
      summary: "docs",
      rejectionCode: null,
      recordedAt: "2026-11-28T00:00:04.000Z",
      memberOpIds: ["op_doc_3"],
    }),
    outcome({
      opId: "op_future_4",
      firstRevision: 4,
      lastRevision: 4,
      summary: "forward",
      rejectionCode: null,
      recordedAt: "2026-11-28T00:00:05.000Z",
      memberOpIds: ["op_future_4"],
    }),
  ];
  return { events, outcomes };
}

function plantParityObjects(storeDir: string): { readonly hotFile: string; readonly hotMtimeNs: bigint } {
  const hotBody = Buffer.from("hello-hot");
  const hotFile = placeObject(storeDir, sha256(hotBody), hotBody);
  return { hotFile, hotMtimeNs: statSync(hotFile).mtimeNs };
}

test("streaming NDJSON hydration matches appendCommand and the legacy JSON seed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-seed-parity-"));
  const referenceDir = path.join(root, "reference");
  const ndjsonDir = path.join(root, "ndjson");
  const jsonDir = path.join(root, "json");
  try {
    const { events, outcomes } = paritySeed();
    const position = metadata(4, 11);
    for (const dir of [referenceDir, ndjsonDir, jsonDir]) mkdirSync(generationDir(dir), { recursive: true });
    const ndjsonObjects = plantParityObjects(generationDir(ndjsonDir));
    plantParityObjects(generationDir(referenceDir));
    plantParityObjects(generationDir(jsonDir));
    writeNdjson(generationDir(ndjsonDir), events, outcomes);
    writeJson(generationDir(jsonDir), events, outcomes);
    await appendReference(referenceDir, events, outcomes, position);
    await hydrateReplicaSeed(ndjsonDir, position);
    await hydrateReplicaSeed(jsonDir, position);
    const referenceLedger = ledgerSnapshot(path.join(generationDir(referenceDir), "ledger.sqlite"));
    assert.equal(ledgerSnapshot(path.join(generationDir(ndjsonDir), "ledger.sqlite")), referenceLedger);
    assert.equal(ledgerSnapshot(path.join(generationDir(jsonDir), "ledger.sqlite")), referenceLedger);
    const referenceProjection = await projectionWitness(referenceDir);
    assert.deepEqual(await projectionWitness(ndjsonDir), referenceProjection);
    assert.deepEqual(await projectionWitness(jsonDir), referenceProjection);
    assert.match(referenceProjection.digest ?? "", /^sha256:[0-9a-f]{64}$/u);
    assert.equal(referenceProjection.watermark, 4);
    assert.equal(existsSync(path.join(generationDir(ndjsonDir), "canonical-seed.ndjson")), false);
    assert.equal(existsSync(path.join(generationDir(ndjsonDir), "canonical-seed.checkpoint.json")), false);
    assert.equal(statSync(ndjsonObjects.hotFile).mtimeNs, ndjsonObjects.hotMtimeNs);
    assert.equal(statSync(ndjsonObjects.hotFile).size, Buffer.from("hello-hot").length);
    assert.equal(
      existsSync(
        path.join(generationDir(ndjsonDir), "objects", "sha256", sha256("cold").slice(0, 2), sha256("cold").slice(2)),
      ),
      false,
    );
  } finally {
    removeTempRepository(root);
  }
});

test("checkpoint resume replays a partial batch without duplicating rows", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-seed-resume-"));
  const partialDir = path.join(root, "partial");
  const fullDir = path.join(root, "full");
  try {
    const events = Array.from({ length: 6 }, (_, index) =>
      eventRow(index + 1, taskEvent(index + 1, `task_${index + 1}`), `2026-11-28T00:00:0${index + 1}.100Z`),
    );
    const outcomes = events.map((row, index) =>
      outcome({
        opId: row.opId,
        firstRevision: row.revision,
        lastRevision: row.revision,
        summary: `create ${index + 1}`,
        rejectionCode: null,
        recordedAt: `2026-11-28T00:00:0${index + 1}.000Z`,
        memberOpIds: [row.opId],
      }),
    );
    const position = metadata(6, 6);
    mkdirSync(generationDir(partialDir), { recursive: true });
    mkdirSync(generationDir(fullDir), { recursive: true });
    writeNdjson(generationDir(partialDir), events, outcomes);
    writeNdjson(generationDir(fullDir), events, outcomes);
    await hydrateReplicaSeed(partialDir, position, { suspendAfterOutcomes: 2 });
    const storeDir = generationDir(partialDir);
    assert.equal(existsSync(path.join(storeDir, "canonical-seed.ndjson")), true);
    assert.deepEqual(JSON.parse(readFileSync(path.join(storeDir, "canonical-seed.checkpoint.json"), "utf8")), {
      processedOutcomes: 2,
    });
    assert.equal(countRows(path.join(storeDir, "ledger.sqlite"), "event"), 2);
    assert.equal(countRows(path.join(storeDir, "ledger.sqlite"), "command_outcome"), 2);
    writeFileSync(path.join(storeDir, "canonical-seed.checkpoint.json"), JSON.stringify({ processedOutcomes: 1 }));
    await hydrateReplicaSeed(partialDir, position);
    await hydrateReplicaSeed(fullDir, position);
    assert.equal(
      ledgerSnapshot(path.join(storeDir, "ledger.sqlite")),
      ledgerSnapshot(path.join(generationDir(fullDir), "ledger.sqlite")),
    );
    assert.deepEqual(await projectionWitness(partialDir), await projectionWitness(fullDir));
    assert.equal(countRows(path.join(storeDir, "ledger.sqlite"), "event"), 6);
    const db = new DatabaseSync(sqliteDatabasePath(path.join(storeDir, "ledger.sqlite")), { readOnly: true });
    try {
      const distinct = db.prepare("SELECT COUNT(DISTINCT op_id) AS n FROM event").get() as { n: number };
      assert.equal(Number(distinct.n), 6);
    } finally {
      db.close();
    }
    assert.equal(existsSync(path.join(storeDir, "canonical-seed.ndjson")), false);
    assert.equal(existsSync(path.join(storeDir, "canonical-seed.checkpoint.json")), false);
  } finally {
    removeTempRepository(root);
  }
});

const BULK_COUNT = 20_000;
const BULK_PAD = "q".repeat(8_000);
const BLOB_BYTES = 48 * 1024 * 1024;
// A process-wide --max-old-space-size overrides Worker resourceLimits. Start the
// two fixtures in a clean Node host so the runner's heap budget cannot mask an OOM.
function runWorker(fixture: string, workerData: object, oldMb: number, youngMb: number, preload = "") {
  const host = `
    import { Worker } from "node:worker_threads";
    import { once } from "node:events";
    const [url, options] = JSON.parse(process.argv[1]);
    const worker = new Worker(new URL(url), options);
    try {
      let result;
      worker.once("message", report => { result = { report, limits: worker.resourceLimits }; });
      const [code] = await once(worker, "exit");
      if (code !== 0 || !result) throw new Error("seed worker exited without a result: " + code);
      console.log(JSON.stringify(result));
    } catch (error) {
      if (error.code !== "ERR_WORKER_OUT_OF_MEMORY") throw error;
      console.log(JSON.stringify({ code: error.code }));
    }
  `;
  const options = {
    execArgv: preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : [],
    resourceLimits: { maxOldGenerationSizeMb: oldMb, maxYoungGenerationSizeMb: youngMb },
    workerData,
  };
  const input = JSON.stringify([new URL(fixture, import.meta.url).href, options]);
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", host, input], {
      env: { ...process.env, NODE_OPTIONS: undefined },
      encoding: "utf8",
    }),
  );
}

// Observe the object itself, including short-lived reads between memory samples.
// Install before the hydrator imports fs. Only this disposable worker is patched.
const guardExistingBlob = `
  import fs from "node:fs";
  import assert from "node:assert/strict";
  import { syncBuiltinESMExports } from "node:module";
  import { fileURLToPath } from "node:url";
  import { resolve } from "node:path";
  import { workerData } from "node:worker_threads";
  let reads = 0;
  function guard(api, name) {
    const original = api[name];
    api[name] = function (file, ...args) {
      if (typeof file !== "number" && resolve(file instanceof URL ? fileURLToPath(file) : String(file)) === workerData.blobPath) {
        reads++;
        throw new Error("existing blob read via " + name);
      }
      return original.call(this, file, ...args);
    };
  }
  for (const name of ["open", "openSync", "readFile", "readFileSync", "createReadStream", "openAsBlob"]) guard(fs, name);
  for (const name of ["open", "readFile"]) guard(fs.promises, name);
  syncBuiltinESMExports();
  const { readFileSync } = await import("node:fs");
  assert.throws(() => readFileSync(workerData.blobPath), /existing blob read via readFileSync/);
  process.on("beforeExit", () => assert.equal(reads, 1, "hydration attempted to read an existing blob"));
`;

test("NDJSON hydration keeps a bounded heap and does not read an existing blob", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-seed-heap-"));
  const storeDir = generationDir(root);
  try {
    mkdirSync(storeDir, { recursive: true });
    const chunk = Buffer.alloc(1024 * 1024, 9);
    const hash = createHash("sha256");
    const blobSource = path.join(root, "blob-source.bin");
    const blobFd = openSync(blobSource, "w");
    for (let index = 0; index < BLOB_BYTES / chunk.length; index += 1) {
      hash.update(chunk);
      writeSync(blobFd, chunk);
    }
    closeSync(blobFd);
    const blobSha = hash.digest("hex");
    const blobFile = path.join(storeDir, "objects", "sha256", blobSha.slice(0, 2), blobSha.slice(2));
    mkdirSync(path.dirname(blobFile), { recursive: true });
    copyFileSync(blobSource, blobFile);
    const beforeBlob = statSync(blobFile);
    const doc = docEvent({
      revision: 1,
      changes: [{ path: "tasks/task_bulk/plan.md", sha256: blobSha, size: BLOB_BYTES }],
    });
    assert.equal(
      canonicalEventContentClaims(parseCanonicalEvent(doc) as never).some((claim) => claim.sha256 === blobSha),
      true,
    );
    const ndjsonPath = path.join(storeDir, "canonical-seed.ndjson");
    const ndjsonFd = openSync(ndjsonPath, "w");
    const writeLine = (value: unknown) => writeSync(ndjsonFd, `${JSON.stringify(value)}\n`);
    writeLine({ kind: "header", schema: "canonical-seed-ndjson/v1", writer });
    writeLine({
      kind: "event",
      row: eventRow(1, doc, "2026-11-28T00:00:01.100Z"),
    });
    for (let index = 0; index < BULK_COUNT; index += 1) {
      const revision = index + 2;
      const eventJson = serializePersistedCanonicalEvent(
        {
          schema: "task-event/v2",
          eventId: `ev_bulk_${revision}`,
          workspaceRevision: revision,
          opId: `op_bulk_${revision}`,
          taskId: "task_bulk",
          type: "task_created",
          actor,
          source: "local",
          occurredAt: "2026-11-28T00:00:06.000Z",
          payload: { pad: BULK_PAD, n: index },
        } as never,
        { allowUnknownForwardFields: true },
      );
      writeLine({
        kind: "event",
        row: eventRow(revision, eventJson, "2026-11-28T00:00:06.100Z"),
      });
    }
    writeLine({
      kind: "outcome",
      row: outcome({
        opId: "op_doc_1",
        firstRevision: 1,
        lastRevision: 1,
        summary: "blob",
        rejectionCode: null,
        recordedAt: "2026-11-28T00:00:01.000Z",
        memberOpIds: ["op_doc_1"],
      }),
    });
    for (let index = 0; index < BULK_COUNT; index += 1) {
      const revision = index + 2;
      writeLine({
        kind: "outcome",
        row: outcome({
          opId: `op_bulk_${revision}`,
          firstRevision: revision,
          lastRevision: revision,
          summary: "bulk",
          rejectionCode: null,
          recordedAt: "2026-11-28T00:00:06.000Z",
          memberOpIds: [`op_bulk_${revision}`],
        }),
      });
    }
    closeSync(ndjsonFd);
    const ndjsonBytes = statSync(ndjsonPath).size;
    assert.ok(ndjsonBytes > 100 * 1024 * 1024, `synthetic seed is ${ndjsonBytes} bytes`);
    const hydrated = runWorker(
      "./fixtures/replica-seed-hydrate-worker.ts",
      { rootDir: root, metadata: metadata(BULK_COUNT + 1, BULK_COUNT + 1), blobPath: blobFile },
      96,
      48,
      guardExistingBlob,
    );
    assert.equal(hydrated.limits?.maxOldGenerationSizeMb, 96, JSON.stringify(hydrated));
    t.diagnostic(`seed heap=96 MiB externalDelta=${hydrated.report.externalDelta} blobBytes=${BLOB_BYTES}`);
    assert.equal(statSync(blobFile).size, beforeBlob.size);
    assert.equal(statSync(blobFile).mtimeNs, beforeBlob.mtimeNs);
    assert.equal(countRows(path.join(storeDir, "ledger.sqlite"), "event"), BULK_COUNT + 1);
    const control = runWorker("./fixtures/replica-seed-buffer-control.mjs", { ndjsonPath, blobPath: blobFile }, 32, 8);
    assert.equal(control.code, "ERR_WORKER_OUT_OF_MEMORY", JSON.stringify(control));
  } finally {
    removeTempRepository(root);
  }
});
