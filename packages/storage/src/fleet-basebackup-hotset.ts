import { DatabaseSync } from "node:sqlite";
import { isMainThread, Worker } from "node:worker_threads";
import path from "node:path";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel";
import { RAW_ARTIFACT_POLICY_ID as RAW_ARTIFACT_KIND } from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import {
  canonicalDocumentClaims,
  canonicalDocumentRetirements,
  contentClaims,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import type { BaseBackupObjectEntry, BaseBackupObjectTier } from "./fleet-basebackup.ts";

/**
 * Opt-in floor for callers that still want small terminal payloads kept hot.
 * The classifier default (option omitted, or `0`) defers every cold-eligible size.
 */
export const COLD_BLOB_SIZE_THRESHOLD_BYTES = 64 * 1024;

/**
 * Version stamp for `fleet-basebackup/v4` split hot/cold manifest semantics.
 * Bump whenever hot/cold membership changes so Center discards cached v4 `pin.json`
 * snapshots instead of serving a manifest built by the previous classifier.
 */
export const FLEET_BASEBACKUP_V4_HOTSET_VERSION = 3;

const TERMINAL_TASK_STATUSES = new Set(["done", "cancelled", "archived", "completed", "closed", "abandoned"]);
const TASK_FOLDER_PATH_RE = /^tasks\/([^/]+)(?:\/|$)/u;
const TASK_ID_PREFIX_RE = /^(task_[A-Za-z0-9_]+)/u;
const HOT_OBJECT_BUCKET: BaseBackupObjectTier = "hot";
const COLD_OBJECT_BUCKET: BaseBackupObjectTier = "cold";

export interface HotSetTrackerOptions {
  /** Explicitly retain the historical minimum size for terminal-task payloads. */
  readonly coldThresholdBytes?: number;
  /**
   * When true, keep text document claims hot for consumers that require hydrated document bodies.
   * PG basebackup emits `task.sqlite` and does not need this legacy seed behavior.
   */
  readonly requireTextDocumentsHot?: boolean;
}

interface TrackedObject {
  readonly sha256: string;
  size: number;
  pinnedHot: boolean;
  coldTaskId: string | Set<string> | null;
}

function recordColdTaskId(tracked: TrackedObject, taskId: string): void {
  if (tracked.coldTaskId === null) {
    tracked.coldTaskId = taskId;
  } else if (typeof tracked.coldTaskId === "string") {
    if (tracked.coldTaskId !== taskId) tracked.coldTaskId = new Set([tracked.coldTaskId, taskId]);
  } else {
    tracked.coldTaskId.add(taskId);
  }
}

function isTerminalTask(taskId: string, taskStatuses: ReadonlyMap<string, string>): boolean {
  const status = taskStatuses.get(taskId);
  return status !== undefined && TERMINAL_TASK_STATUSES.has(status);
}

function areAllColdTasksTerminal(
  coldTaskId: string | Set<string> | null,
  taskStatuses: ReadonlyMap<string, string>,
): boolean {
  if (coldTaskId === null) return false;
  if (typeof coldTaskId === "string") return isTerminalTask(coldTaskId, taskStatuses);
  if (coldTaskId.size === 0) return false;
  for (const taskId of coldTaskId) {
    if (!isTerminalTask(taskId, taskStatuses)) return false;
  }
  return true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTaskIdFromFolder(folder: string, knownTaskIds?: ReadonlyMap<string, string>): string {
  if (knownTaskIds && knownTaskIds.size > 0) {
    if (knownTaskIds.has(folder)) return folder;
    for (let dash = folder.lastIndexOf("-"); dash > 0; dash = folder.lastIndexOf("-", dash - 1)) {
      const candidate = folder.slice(0, dash);
      if (knownTaskIds.has(candidate)) return candidate;
    }
  }
  const match = TASK_ID_PREFIX_RE.exec(folder);
  if (match) return match[1]!;
  return folder;
}

function normalizedDocumentPath(documentPath: string): string {
  return documentPath.replace(/^harness\//u, "");
}

/** Task-package folder (`tasks/<id-or-slug>/...`), or null for shared ledger documents. */
function taskFolderOf(documentPath: string): string | null {
  const match = TASK_FOLDER_PATH_RE.exec(normalizedDocumentPath(documentPath));
  return match ? match[1]! : null;
}

function extractTaskIdFromEvent(event: PersistedCanonicalEventV1): string | null {
  const record = asRecord(event);
  if (record && typeof record.taskId === "string" && record.taskId.length > 0) return record.taskId;
  const payload = asRecord(event.payload);
  if (!payload) return null;
  if (typeof payload.taskId === "string" && payload.taskId.length > 0) return payload.taskId;
  const task = asRecord(payload.task);
  if (task && typeof task.taskId === "string" && task.taskId.length > 0) return task.taskId;
  if (task && typeof task.id === "string" && task.id.length > 0) return task.id;
  const taskBinding = asRecord(payload.taskBinding);
  if (taskBinding && typeof taskBinding.taskId === "string" && taskBinding.taskId.length > 0) {
    return taskBinding.taskId;
  }
  const entity = asRecord(payload.entity);
  if (entity) {
    if (typeof entity.taskId === "string" && entity.taskId.length > 0) return entity.taskId;
    const entityTask = asRecord(entity.task);
    if (entityTask && typeof entityTask.taskId === "string" && entityTask.taskId.length > 0) {
      return entityTask.taskId;
    }
  }
  return null;
}

function updateTaskStatusFromEvent(
  event: PersistedCanonicalEventV1,
  taskStatuses: Map<string, string>,
  sessionTaskIds: Map<string, string>,
): void {
  const payload = asRecord(event.payload);
  const taskId = extractTaskIdFromEvent(event);
  if (payload && typeof payload.runtimeSessionId === "string" && payload.runtimeSessionId.length > 0 && taskId) {
    sessionTaskIds.set(payload.runtimeSessionId, taskId);
  }
  if (!taskId) return;
  const type = String(event.type);
  const taskRecord = asRecord(payload?.task);
  if (taskRecord && typeof taskRecord.status === "string" && taskRecord.status.length > 0) {
    taskStatuses.set(taskId, taskRecord.status);
    return;
  }
  const entity = asRecord(payload?.entity);
  const entityTask = entity?.kind === "task" ? asRecord(entity.task) : null;
  if (entityTask && typeof entityTask.status === "string" && entityTask.status.length > 0) {
    taskStatuses.set(taskId, entityTask.status);
    return;
  }
  if (type === "task_completed" || type === "task_archived" || type === "task_superseded" || type === "task_deleted") {
    taskStatuses.set(taskId, "done");
    return;
  }
  if (type === "task_created" || type === "task_bootstrapped") {
    const status = typeof payload?.status === "string" ? payload.status : "planned";
    taskStatuses.set(taskId, status);
    return;
  }
  if (
    type === "execution_started" ||
    type === "task_reopened" ||
    type === "submission_returned" ||
    type === "lease_renewed" ||
    type === "execution_submitted" ||
    type === "submission_forwarded"
  ) {
    taskStatuses.set(taskId, "active");
    return;
  }
  if (type === "task_transitioned") {
    const nextStatus =
      typeof payload?.toStatus === "string"
        ? payload.toStatus
        : typeof payload?.nextStatus === "string"
          ? payload.nextStatus
          : typeof payload?.status === "string"
            ? payload.status
            : null;
    if (nextStatus !== null) taskStatuses.set(taskId, nextStatus);
  }
}

/**
 * Resolves the cold-eligible task ID when the claim belongs only to a task package.
 * Shared ledger documents (decisions, facts, agents, squads, schedules, settings, KB, and any
 * path outside `tasks/`) return null so they stay hot. Live `document_head` bytes are restored
 * to hot later: `hydrateDocumentRow` and `applyCanonicalTree` read them from local CAS during
 * the replica stream, before `fleet.blob.get/v1` heal runs.
 */
function coldEligibleTaskIdForDigest(
  event: PersistedCanonicalEventV1,
  targetSha256: string,
  docPath: string | undefined,
  taskStatuses: ReadonlyMap<string, string>,
  sessionTaskIds: ReadonlyMap<string, string>,
  requireTextDocumentsHot: boolean,
): string | null {
  const payload = asRecord(event.payload);
  const type = String(event.type);

  // Check explicit document paths carried in doc-event/v1, task-event/v1, or carried claims.
  const matchedPaths: string[] = [];
  let matchedTextDoc = false;
  if (typeof docPath === "string" && docPath.length > 0) matchedPaths.push(docPath);
  const collectChanges = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const rawChange of list) {
      const change = asRecord(rawChange);
      if (!change || typeof change.path !== "string") continue;
      const candidate = asRecord(change.candidate);
      const blob = asRecord(change.blob);
      const sha =
        typeof candidate?.sha256 === "string"
          ? candidate.sha256
          : typeof blob?.sha256 === "string"
            ? blob.sha256
            : typeof change.sha256 === "string"
              ? change.sha256
              : typeof change.blobSha256 === "string"
                ? change.blobSha256
                : null;
      if (sha === targetSha256) {
        matchedPaths.push(change.path);
        const docKind = change["policyId"];
        if (typeof docKind === "string" && docKind !== RAW_ARTIFACT_KIND) matchedTextDoc = true;
      }
    }
  };
  if (payload) {
    collectChanges(payload.changes);
    collectChanges(payload.documentClaims);
    collectChanges(payload.carriedDocumentClaims);
  }
  if (requireTextDocumentsHot && matchedTextDoc) return null;
  if (payload && typeof payload.path === "string" && payload.path.length > 0 && matchedPaths.length === 0) {
    matchedPaths.push(payload.path);
  }
  if (matchedPaths.length > 0) {
    let resolvedTaskId: string | null = null;
    for (const logicalPath of matchedPaths) {
      const folder = taskFolderOf(logicalPath);
      if (folder === null) {
        // A shared ledger path (decisions, facts, agents, settings, KB, ...) keeps the object hot.
        return null;
      }
      resolvedTaskId = extractTaskIdFromEvent(event) ?? extractTaskIdFromFolder(folder, taskStatuses);
    }
    return resolvedTaskId;
  }

  // Runtime execution result / handoff / CI evidence payloads attached to a specific task.
  if (
    type === "runtime_session_outcome_observed" ||
    type === "runtime_handoff_exported" ||
    type === "ci_run_observed" ||
    type === "task_artifact_attached"
  ) {
    const directTaskId = extractTaskIdFromEvent(event);
    if (directTaskId !== null) return directTaskId;
    if (payload && typeof payload.runtimeSessionId === "string") {
      return sessionTaskIds.get(payload.runtimeSessionId) ?? null;
    }
    return null;
  }

  return null;
}

const HOTSET_TRACKER_SNAPSHOT_SCHEMA = "hotset-tracker-snapshot/v1";

export interface HotSetTrackerSnapshot {
  readonly schema: typeof HOTSET_TRACKER_SNAPSHOT_SCHEMA;
  readonly hotsetVersion: number;
  readonly coldThresholdBytes: number | null;
  readonly requireTextDocumentsHot: boolean;
  readonly taskStatuses: readonly (readonly [string, string])[];
  readonly sessionTaskIds: readonly (readonly [string, string])[];
  readonly documentHeads: readonly (readonly [string, string | null])[];
  readonly objects: readonly (readonly [
    sha256: string,
    size: number,
    pinnedHot: boolean,
    coldTaskId: string | readonly string[] | null,
  ])[];
}

export interface HotSetTracker {
  readonly observeEvent: (event: PersistedCanonicalEventV1) => void;
  readonly finalize: (resolveSize?: (sha256: string) => number) => {
    readonly entries: readonly BaseBackupObjectEntry[];
    readonly hotCount: number;
    readonly coldCount: number;
  };
  readonly claimedSha256s: () => readonly string[];
  readonly exportSnapshot: () => HotSetTrackerSnapshot;
}

interface HotSetTrackerState {
  readonly taskStatuses: Map<string, string>;
  readonly sessionTaskIds: Map<string, string>;
  readonly documentHeads: Map<string, string | null>;
  readonly objects: Map<string, TrackedObject>;
}

function buildHotSetTracker(options: HotSetTrackerOptions, initial?: HotSetTrackerState): HotSetTracker {
  const coldThresholdBytes = options.coldThresholdBytes ?? COLD_BLOB_SIZE_THRESHOLD_BYTES;
  const hasExplicitColdThreshold = options.coldThresholdBytes !== undefined;
  const requireTextDocumentsHot = options.requireTextDocumentsHot ?? false;
  const taskStatuses = initial?.taskStatuses ?? new Map<string, string>();
  const sessionTaskIds = initial?.sessionTaskIds ?? new Map<string, string>();
  const documentHeads = initial?.documentHeads ?? new Map<string, string | null>();
  const objects = initial?.objects ?? new Map<string, TrackedObject>();

  return {
    observeEvent(event: PersistedCanonicalEventV1): void {
      updateTaskStatusFromEvent(event, taskStatuses, sessionTaskIds);
      const docClaims = canonicalDocumentClaims(event);
      let sharedLedgerDigests: Set<string> | null = null;
      for (const claim of docClaims) {
        documentHeads.set(normalizedDocumentPath(claim.path), claim.sha256);
        if (!objects.has(claim.sha256)) {
          objects.set(claim.sha256, {
            sha256: claim.sha256,
            size: claim.size,
            pinnedHot: false,
            coldTaskId: null,
          });
        }
        if (taskFolderOf(claim.path) === null) {
          (sharedLedgerDigests ??= new Set<string>()).add(claim.sha256);
        }
      }
      for (const retirement of canonicalDocumentRetirements(event)) {
        documentHeads.set(normalizedDocumentPath(retirement.path), null);
      }
      for (const ref of contentClaims(event)) {
        let tracked = objects.get(ref.sha256);
        if (!tracked) {
          tracked = {
            sha256: ref.sha256,
            size: ref.size,
            pinnedHot: false,
            coldTaskId: null,
          };
          objects.set(ref.sha256, tracked);
        } else if (ref.size > tracked.size) {
          tracked.size = ref.size;
        }
        if (tracked.pinnedHot) continue;
        if (sharedLedgerDigests !== null && sharedLedgerDigests.has(ref.sha256)) {
          tracked.pinnedHot = true;
          tracked.coldTaskId = null;
          continue;
        }
        const docPath = "path" in ref && typeof ref.path === "string" ? ref.path : undefined;
        const coldTaskId = coldEligibleTaskIdForDigest(
          event,
          ref.sha256,
          docPath,
          taskStatuses,
          sessionTaskIds,
          requireTextDocumentsHot,
        );
        if (coldTaskId === null) {
          tracked.pinnedHot = true;
          tracked.coldTaskId = null;
        } else {
          recordColdTaskId(tracked, coldTaskId);
        }
      }
    },

    claimedSha256s(): readonly string[] {
      return [...objects.keys()];
    },

    exportSnapshot(): HotSetTrackerSnapshot {
      const serializedObjects: Array<
        readonly [sha256: string, size: number, pinnedHot: boolean, coldTaskId: string | readonly string[] | null]
      > = [];
      for (const tracked of objects.values()) {
        serializedObjects.push([
          tracked.sha256,
          tracked.size,
          tracked.pinnedHot,
          tracked.coldTaskId instanceof Set ? [...tracked.coldTaskId] : tracked.coldTaskId,
        ]);
      }
      return {
        schema: HOTSET_TRACKER_SNAPSHOT_SCHEMA,
        hotsetVersion: FLEET_BASEBACKUP_V4_HOTSET_VERSION,
        coldThresholdBytes: hasExplicitColdThreshold ? coldThresholdBytes : null,
        requireTextDocumentsHot,
        taskStatuses: [...taskStatuses.entries()],
        sessionTaskIds: [...sessionTaskIds.entries()],
        documentHeads: [...documentHeads.entries()],
        objects: serializedObjects,
      };
    },

    finalize(resolveSize?: (sha256: string) => number) {
      const liveDocumentHeadDigests = new Set<string>();
      for (const digest of documentHeads.values()) {
        if (digest !== null) liveDocumentHeadDigests.add(digest);
      }
      const hotEntries: BaseBackupObjectEntry[] = [];
      const coldEntries: BaseBackupObjectEntry[] = [];
      for (const tracked of objects.values()) {
        const size = resolveSize ? resolveSize(tracked.sha256) : tracked.size;
        const deferred =
          !tracked.pinnedHot &&
          !liveDocumentHeadDigests.has(tracked.sha256) &&
          areAllColdTasksTerminal(tracked.coldTaskId, taskStatuses) &&
          (!hasExplicitColdThreshold || size >= coldThresholdBytes);
        const bucket: BaseBackupObjectTier = deferred ? COLD_OBJECT_BUCKET : HOT_OBJECT_BUCKET;
        const entry: BaseBackupObjectEntry = { sha256: tracked.sha256, size, tier: bucket };
        if (deferred) coldEntries.push(entry);
        else hotEntries.push(entry);
      }
      return {
        entries: [...hotEntries, ...coldEntries],
        hotCount: hotEntries.length,
        coldCount: coldEntries.length,
      };
    },
  };
}

function parseStringMap(raw: unknown): Map<string, string> | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, string>();
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [key, value] = entry as [unknown, unknown];
    if (typeof key !== "string" || key.length === 0 || typeof value !== "string" || value.length === 0) return null;
    if (map.has(key)) return null;
    map.set(key, value);
  }
  return map;
}

function parseDocumentHeadsMap(raw: unknown): Map<string, string | null> | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, string | null>();
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [docPath, digest] = entry as [unknown, unknown];
    if (typeof docPath !== "string" || docPath.length === 0) return null;
    if (digest !== null && (typeof digest !== "string" || digest.length === 0)) return null;
    if (map.has(docPath)) return null;
    map.set(docPath, digest);
  }
  return map;
}

function parseTrackedObjectsMap(raw: unknown): Map<string, TrackedObject> | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, TrackedObject>();
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 4) return null;
    const [sha256, size, pinnedHot, rawColdTaskId] = entry as [unknown, unknown, unknown, unknown];
    if (typeof sha256 !== "string" || sha256.length === 0 || map.has(sha256)) return null;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null;
    if (typeof pinnedHot !== "boolean") return null;
    let coldTaskId: string | Set<string> | null;
    if (rawColdTaskId === null) {
      coldTaskId = null;
    } else if (typeof rawColdTaskId === "string") {
      if (rawColdTaskId.length === 0) return null;
      coldTaskId = rawColdTaskId;
    } else if (Array.isArray(rawColdTaskId) && rawColdTaskId.length > 0) {
      const taskIds = new Set<string>();
      for (const item of rawColdTaskId) {
        if (typeof item !== "string" || item.length === 0) return null;
        taskIds.add(item);
      }
      coldTaskId = taskIds;
    } else {
      return null;
    }
    if (pinnedHot && coldTaskId !== null) return null;
    map.set(sha256, { sha256, size, pinnedHot, coldTaskId });
  }
  return map;
}

/**
 * Deterministic single-pass hot/cold classifier for `fleet-basebackup/v4`.
 *
 * Hot set (always eagerly transferred during Edge Join):
 * - Every currently reachable `document_head` blob, including terminal-task plans, logs, and
 *   artifacts. Schema v40 `hydrateDocumentRow` and `applyCanonicalTree` read those bytes from
 *   local CAS during the replica stream; cold deferral would fail closed before blob fetch.
 * - Every shared ledger document outside `tasks/` (decisions, facts, agents, squads, schedules,
 *   settings, KB), including superseded revisions.
 * - Every blob belonging to an active/non-terminal task, including its historical revisions.
 * - Any blob shared between a cold payload and any hot reference (hot wins).
 *
 * Cold set (deferred for on-demand `fleet.blob.get/v1` or explicit `prefetch --all`):
 * - Terminal-task content that is not a live `document_head`: superseded task documents
 *   (`task_plan.md`, `closeout.md`, logs), retired or replaced artifacts, and runtime/CI/handoff
 *   payloads. Size is not a floor unless the caller passes a positive `coldThresholdBytes`.
 */
export function createHotSetTracker(options: HotSetTrackerOptions = {}): HotSetTracker {
  return buildHotSetTracker(options);
}

function isOptionalFiniteNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

/**
 * Hydrate a `HotSetTracker` from a validated `hotset-tracker-snapshot/v1` payload.
 * Returns `null` (fail closed) on schema/version/option mismatch or malformed structure.
 */
export function createHotSetTrackerFromSnapshot(
  snapshot: unknown,
  expectedOptions?: HotSetTrackerOptions,
): HotSetTracker | null {
  const record = asRecord(snapshot);
  if (!record) return null;
  if (record.schema !== HOTSET_TRACKER_SNAPSHOT_SCHEMA) return null;
  if (record.hotsetVersion !== FLEET_BASEBACKUP_V4_HOTSET_VERSION) return null;
  const rawThreshold = record.coldThresholdBytes;
  if (!isOptionalFiniteNumber(rawThreshold)) return null;
  if (typeof record.requireTextDocumentsHot !== "boolean") return null;
  if (expectedOptions !== undefined) {
    const expectedColdThreshold = expectedOptions.coldThresholdBytes ?? null;
    const expectedRequireTextDocumentsHot = expectedOptions.requireTextDocumentsHot ?? false;
    if (rawThreshold !== expectedColdThreshold || record.requireTextDocumentsHot !== expectedRequireTextDocumentsHot) {
      return null;
    }
  }
  const taskStatuses = parseStringMap(record.taskStatuses);
  if (!taskStatuses) return null;
  const sessionTaskIds = parseStringMap(record.sessionTaskIds);
  if (!sessionTaskIds) return null;
  const documentHeads = parseDocumentHeadsMap(record.documentHeads);
  if (!documentHeads) return null;
  const objects = parseTrackedObjectsMap(record.objects);
  if (!objects) return null;
  return buildHotSetTracker(
    {
      ...(rawThreshold !== null ? { coldThresholdBytes: rawThreshold } : {}),
      requireTextDocumentsHot: record.requireTextDocumentsHot,
    },
    { taskStatuses, sessionTaskIds, documentHeads, objects },
  );
}

/** Lists all distinct content object SHA-256 digests claimed by events in a SQLite replica ledger. */
export function listLedgerClaimedContentObjects(ledgerPath: string): Promise<readonly string[]> {
  if (!isMainThread) return Promise.resolve(listLedgerClaimedContentObjectsInWorker(ledgerPath));
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL(`./fleet-content-claims-worker${path.extname(import.meta.filename)}`, import.meta.url),
      {
        name: "fleet-claims",
        workerData: ledgerPath,
      },
    );
    worker.once("message", (sha256s: readonly string[]) => resolve(sha256s));
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`content claim worker exited with code ${code}`));
    });
  });
}

export function listLedgerClaimedContentObjectsInWorker(ledgerPath: string): readonly string[] {
  const ledger = new DatabaseSync(ledgerPath, { readOnly: true });
  const seen = new Set<string>();
  try {
    // Serialized claims carry a sha256 field, so ordinary events can be discarded before JSON parsing.
    for (const row of ledger
      .prepare("SELECT event_json FROM event WHERE event_json LIKE '%sha256%' ORDER BY revision")
      .iterate()) {
      const event = JSON.parse(String(row.event_json)) as PersistedCanonicalEventV1;
      for (const ref of contentClaims(event)) {
        seen.add(ref.sha256);
      }
      for (const match of String(row.event_json).matchAll(/"sha256"\s*:\s*"([0-9a-f]{64})"/gu)) seen.add(match[1]!);
    }
  } finally {
    ledger.close();
  }
  return [...seen];
}
