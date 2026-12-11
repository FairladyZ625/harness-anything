import {
  isAcceptedContentVerified,
  listCanonicalDocuments,
  listProjectedTaskDocuments,
  readDocAction,
  readProjectedDocument,
  TASK_DOCUMENT_INLINE_BYTES_MAX,
} from "@harness-anything/application/internal/queries/doc-sync-reads.ts";
import { projectedTaskNotFound } from "@harness-anything/application/internal/queries/projection-task-read.ts";
import {
  readCanonicalRuntimeResult,
  runtimeResultSha256,
} from "@harness-anything/application/internal/queries/runtime-result-read.ts";
import { readCollaboratorSchedules } from "@harness-anything/application/internal/queries/schedule-projection.ts";
import {
  readScheduleRuns,
  scheduleRunReportRefs,
} from "@harness-anything/application/internal/queries/schedule-runs-read.ts";
import {
  readSchedulesGui,
  scheduleActionFacet,
  type ScheduleGuiActionKind,
} from "@harness-anything/application/internal/queries/schedules-gui-read.ts";
import { makeAsyncSquadCanonicalReader } from "@harness-anything/application/internal/queries/squad-canonical-read.ts";
import {
  readCompletionDeliveryStatus,
  readTaskCompletion,
} from "@harness-anything/application/internal/queries/task-completion-read.ts";
import {
  DEFAULT_TASK_LIST_LIMIT,
  taskListPayload,
  withWorkspacePackagePaths,
} from "@harness-anything/application/internal/queries/task-list-read.ts";
import { queryCodedError } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import { makeTaskQueryReadModel } from "@harness-anything/application/internal/queries/task-query-read.ts";
import { readEffectiveCloseoutGates } from "@harness-anything/application/internal/queries/task-settings-read.ts";
import { taskShowFromProjection } from "@harness-anything/application/internal/queries/task-show-read.ts";
import {
  projectedTaskSettings,
  resolveTaskRootThreshold,
} from "@harness-anything/application/internal/queries/task-wip-settings.ts";
import { resolveUniquePrefix } from "@harness-anything/application/internal/queries/unique-prefix.ts";
import {
  blockingOf,
  canonicalLedgerCut,
  closeoutReadiness,
  currentExecutionCuts,
  currentSubmittedExecutions,
  documentPath,
  RAW_ARTIFACT_POLICY_ID,
  SETTINGS_ID,
  stableStringify,
  type DispatchLifecycleView,
  type TaskProjectionListQuery,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { taskReviewAttributionPolicy } from "@harness-anything/kernel/internal/domain/task-submission-policy.ts";
import type { PgProjectionReadSession } from "@harness-anything/storage/pg/read-only";

export interface CloudDomainRouteContext {
  readonly repoId: string;
  readonly statelessRoot: string;
  readonly search: URLSearchParams;
  readonly personId: string;
}

export type CloudDomainRoute = (
  projection: PgProjectionReadSession,
  context: CloudDomainRouteContext,
) => Promise<unknown>;

const TASK_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const DOC_RANGE_MAX_BYTES = 64 * 1024;
const DEFAULT_BACKUP_RETENTION = Object.freeze({ keepDays: 3, keepMonthly: true });
const REVIEW_ATTEMPT_END_EVENTS = [
  "runtime_session_exited",
  "runtime_session_outcome_observed",
  "runtime_dispatch_outcome_unknown",
] as const;

type SessionMethodName = Exclude<keyof PgProjectionReadSession, "path">;
type SyncProjectionPrefetch = ReturnType<typeof createAsyncProjectionPrefetch>;

function normalizePrefetchArgs(args: readonly unknown[]): readonly unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

function createAsyncProjectionPrefetch(source: PgProjectionReadSession) {
  const entries = new Map<string, unknown>();
  let dispatchBatchMeta:
    | {
        readonly status: "pending";
        readonly watermark: number;
        readonly sourceRevision: number;
      }
    | {
        readonly status: "ready";
        readonly watermark: number;
        readonly sourceRevision: number;
        readonly nextCursor: string | null;
        readonly rowsByDispatchId: ReadonlyMap<string, DispatchLifecycleView>;
      }
    | null = null;
  const keyOf = (method: string, args: readonly unknown[]): string =>
    `${method}:${stableStringify(normalizePrefetchArgs(args))}`;

  const warm = async <K extends SessionMethodName>(
    method: K,
    ...args: Parameters<PgProjectionReadSession[K]>
  ): Promise<Awaited<ReturnType<PgProjectionReadSession[K]>>> => {
    const key = keyOf(String(method), args);
    if (entries.has(key)) return entries.get(key) as Awaited<ReturnType<PgProjectionReadSession[K]>>;
    const fn = source[method] as (...params: readonly unknown[]) => Promise<unknown>;
    const value = await fn(...args);
    entries.set(key, value);
    return value as Awaited<ReturnType<PgProjectionReadSession[K]>>;
  };

  const set = (method: string, args: readonly unknown[], value: unknown): void => {
    entries.set(keyOf(method, args), value);
  };

  const warmDispatchBatch = async (dispatchIds: readonly string[]): Promise<void> => {
    const unique = [...new Set(dispatchIds)];
    if (unique.length === 0) return;
    const read = await source.readDispatchLifecycle({ by: "dispatch-batch", dispatchIds: unique });
    dispatchBatchMeta =
      read.status === "ready"
        ? {
            status: "ready",
            watermark: read.watermark,
            sourceRevision: read.sourceRevision,
            nextCursor: read.nextCursor,
            rowsByDispatchId: new Map(read.rows.map((row) => [row.attempt.dispatchId, row] as const)),
          }
        : {
            status: "pending",
            watermark: read.watermark,
            sourceRevision: read.sourceRevision,
          };
  };

  const sync = new Proxy(
    { path: source.path },
    {
      get(target, property) {
        if (property === "path") return target.path;
        if (typeof property !== "string") return undefined;
        return (...args: readonly unknown[]) => {
          const key = keyOf(property, args);
          if (entries.has(key)) return entries.get(key);
          if (property === "readDispatchLifecycle" && dispatchBatchMeta !== null) {
            const query = args[0] as { readonly by?: string; readonly dispatchIds?: readonly string[] } | undefined;
            if (query?.by === "dispatch-batch" && Array.isArray(query.dispatchIds)) {
              if (dispatchBatchMeta.status === "pending") return dispatchBatchMeta;
              return {
                status: "ready" as const,
                watermark: dispatchBatchMeta.watermark,
                sourceRevision: dispatchBatchMeta.sourceRevision,
                nextCursor: dispatchBatchMeta.nextCursor,
                rows: query.dispatchIds
                  .map((id) =>
                    dispatchBatchMeta!.status === "ready" ? dispatchBatchMeta!.rowsByDispatchId.get(id) : undefined,
                  )
                  .filter((row): row is DispatchLifecycleView => row !== undefined),
              };
            }
          }
          throw new Error(`Async cloud projection prefetch missing: ${property}(${stableStringify(args)})`);
        };
      },
    },
  ) as unknown as TaskProjectionQueries;

  return { warm, set, warmDispatchBatch, sync };
}

async function warmMaterializationState(prefetch: SyncProjectionPrefetch, taskId: string): Promise<void> {
  const deps = await prefetch.warm("readTaskRelationsByTargets", [`task/${taskId}`], "depends-on");
  const sourceTaskIds = [
    ...new Set(deps.rows.flatMap(({ sourceRef }) => /^task\/([^/]+)$/u.exec(sourceRef)?.[1] ?? [])),
  ];
  await prefetch.warm("readTaskStatuses", sourceTaskIds);
}

async function warmAllActiveRelationPages(
  prefetch: SyncProjectionPrefetch,
  query: Omit<NonNullable<Parameters<PgProjectionReadSession["readRelationQuery"]>[0]>, "cursor">,
) {
  const rows: Awaited<ReturnType<PgProjectionReadSession["readRelationQuery"]>>["rows"][number][] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const read = await prefetch.warm("readRelationQuery", cursor === undefined ? query : { ...query, cursor });
    if (read.status !== "ready") return { ready: false as const, rows: [] as const };
    rows.push(...read.rows);
    const nextCursor = read.page?.nextCursor ?? null;
    if (nextCursor === null) return { ready: true as const, rows };
    if (seenCursors.has(nextCursor)) return { ready: false as const, rows: [] as const };
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

async function warmTaskCompletion(prefetch: SyncProjectionPrefetch, taskId: string): Promise<void> {
  const taskRead = await prefetch.warm("read", taskId);
  const task = taskRead.snapshot.task;
  if (taskRead.status !== "ready" || !task || !taskRead.packagePath) return;
  const snapshot = taskRead.snapshot;
  const contractPath = `${taskRead.packagePath}/task-contract.json`;
  const activeContract = await prefetch.warm("readDocument", contractPath);
  const completedArchive = task.status === "done" && (task.packageDisposition ?? "active") !== "active";
  const contractDoc =
    activeContract.document ??
    (completedArchive ? (await prefetch.warm("readDocumentHistory", contractPath)).document : null);
  if (!contractDoc) return;

  const produces = await prefetch.warm("readRelationQuery", {
    source: `task/${taskId}`,
    relationType: "produces",
    state: "active",
  });
  await prefetch.warm("getEntity", "settings", SETTINGS_ID);
  if (task.presetSnapshotDigest) {
    await prefetch.warm("readPresetSnapshot", task.presetSnapshotDigest);
  }
  await prefetch.warm("readTaskChildCounts", [taskId]);

  const closeoutGates = readEffectiveCloseoutGates(prefetch.sync, snapshot);
  if (task.status === "in_review" && closeoutGates.review !== false) {
    const reviewCuts = currentSubmittedExecutions(snapshot);
    const reviewDispatchIds: string[] = [];
    const reviewSessionIds = new Set<string>();
    for (const execution of reviewCuts) {
      const dispatches = await prefetch.warm("readRuntimeDispatchesByTaskExecution", taskId, execution.executionId);
      for (const row of dispatches) {
        if (row.event.payload.role === "reviewer") {
          reviewDispatchIds.push(row.event.payload.dispatchId);
          reviewSessionIds.add(row.event.payload.runtimeSessionId);
        }
      }
    }
    await prefetch.warmDispatchBatch(reviewDispatchIds);
    for (const sid of reviewSessionIds) {
      await prefetch.warm("readRuntimeSessionEventsByType", sid, [...REVIEW_ATTEMPT_END_EVENTS]);
      await prefetch.warm("readRuntimeSessionEventsByType", sid, ["runtime_session_outcome_observed"]);
    }
  }

  if (closeoutGates.factDisposition && produces.status === "ready") {
    const relationPageLimit = storageReadPolicy.defaultValue.pageSizes.standard;
    const taskRef = `task/${taskId}`;
    const sourcePages = await warmAllActiveRelationPages(prefetch, {
      source: taskRef,
      state: "active",
      limit: relationPageLimit,
    });
    const targetPages = await warmAllActiveRelationPages(prefetch, {
      target: taskRef,
      state: "active",
      limit: relationPageLimit,
    });
    if (!sourcePages.ready || !targetPages.ready) return;
    const taskRelationRows = [
      ...new Map([...sourcePages.rows, ...targetPages.rows].map((edge) => [edge.relationId, edge])).values(),
    ];
    const decisionIds = [
      ...new Set(
        taskRelationRows.flatMap((edge) => {
          if (
            edge.state !== "active" ||
            edge.relationType !== "derives" ||
            edge.targetRef !== taskRef ||
            typeof edge.sourceRef !== "string"
          )
            return [];
          const source = /^decision\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)?$/u.exec(
            edge.sourceRef,
          );
          return source?.[1] ? [source[1]] : [];
        }),
      ),
    ];
    const decisionRead = await prefetch.warm("readDecisions", decisionIds);
    if (decisionRead.status !== "ready") return;
    const claimRefs = decisionRead.decisions.flatMap((decision) =>
      decision.claims
        .filter((claim) => claim.loadBearing)
        .map((claim) => `decision/${decision.decisionId}/${claim.id}`),
    );
    const producedFactRefs = taskRelationRows
      .filter((edge) => edge.relationType === "produces" && edge.sourceRef === taskRef)
      .map((edge) => edge.targetRef);
    const narrowSources = [...new Set([...claimRefs, ...producedFactRefs])];
    const narrowRows: Awaited<ReturnType<PgProjectionReadSession["readRelationQuery"]>>["rows"][number][] = [];
    for (const source of narrowSources) {
      const page = await warmAllActiveRelationPages(prefetch, {
        source,
        state: "active",
        limit: relationPageLimit,
      });
      if (!page.ready) return;
      narrowRows.push(...page.rows);
    }
    const upstreamFactRefs = [
      ...new Set(narrowRows.filter((edge) => edge.relationType === "evidenced-by").map((edge) => edge.targetRef)),
    ];
    for (const target of upstreamFactRefs) {
      const page = await warmAllActiveRelationPages(prefetch, {
        target,
        relationType: "supersedes-fact",
        state: "active",
        limit: relationPageLimit,
      });
      if (!page.ready) return;
    }
  }
}

export function createCloudDomainRoutes(
  fault: (status: number, code: string) => Error,
): ReadonlyMap<string, CloudDomainRoute> {
  const optionalText = (search: URLSearchParams, key: string, maxLength = 256): string | undefined => {
    const value = search.get(key);
    if (value === null) return undefined;
    if (value.length === 0 || value.length > maxLength) throw fault(400, "invalid_command");
    return value;
  };

  const optionalBoolean = (search: URLSearchParams, key: string): boolean | undefined => {
    const value = search.get(key);
    if (value === null) return undefined;
    if (value === "true") return true;
    if (value === "false") return false;
    throw fault(400, "invalid_command");
  };

  const optionalInteger = (
    search: URLSearchParams,
    key: string,
    minimum: number,
    maximum: number,
  ): number | undefined => {
    const raw = search.get(key);
    if (raw === null) return undefined;
    if (!/^\d+$/u.test(raw)) throw fault(400, "invalid_command");
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw fault(400, "invalid_command");
    return value;
  };

  const requiredTaskId = (search: URLSearchParams): string => {
    const taskId = search.get("taskId");
    if (taskId === null || !TASK_ID.test(taskId)) throw fault(400, "invalid_task_id");
    return taskId;
  };

  const namedText = (search: URLSearchParams, key: string): Record<string, string> => {
    const value = optionalText(search, key);
    return value === undefined ? {} : { [key]: value };
  };

  const taskPage = (search: URLSearchParams) => {
    const limitValue = search.get("limit"),
      limit = limitValue === null ? undefined : Number(limitValue),
      cursor = search.get("cursor") ?? undefined,
      { minimumRows, pageSizes } = storageReadPolicy.defaultValue;
    if (
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < minimumRows || limit > pageSizes.standard)) ||
      (cursor !== undefined && (!cursor || cursor.length > pageSizes.summaries))
    )
      throw fault(400, "invalid_page");
    return { ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }) };
  };

  const listQuery = (search: URLSearchParams): TaskProjectionListQuery => {
    const status = optionalText(search, "status");
    const updatedAfter = optionalText(search, "updatedAfter");
    const updatedBefore = optionalText(search, "updatedBefore");
    const parent = search.get("parentTaskId");
    return {
      ...taskPage(search),
      ...(status === undefined ? {} : { status }),
      ...(updatedAfter === undefined ? {} : { updatedAfter }),
      ...(updatedBefore === undefined ? {} : { updatedBefore }),
      ...(parent !== null && TASK_ID.test(parent) ? { parentTaskId: parent } : {}),
    } as TaskProjectionListQuery;
  };

  const listAction = (search: URLSearchParams) => {
    const parent = search.get("parentTaskId");
    const depth = search.get("depth");
    return {
      ...(depth === null ? {} : { depth }),
      ...(parent !== null && TASK_ID.test(parent) ? { parentTaskId: parent } : {}),
      ...namedText(search, "workKind"),
      ...namedText(search, "riskTier"),
      ...namedText(search, "urgency"),
      ...namedText(search, "search"),
    };
  };

  const blobStoreOf = (blobs: ReadonlyMap<string, Uint8Array>) => ({
    readContentBlob: (sha256: string): Uint8Array | null => blobs.get(sha256) ?? null,
    readContentBlobRange: (sha256: string, offset: number, maxBytes: number): Uint8Array | null => {
      const bytes = blobs.get(sha256);
      if (bytes === undefined) return null;
      return offset >= bytes.byteLength ? new Uint8Array(0) : bytes.subarray(offset, offset + maxBytes);
    },
    readContentBlobSize: (sha256: string): number | null => blobs.get(sha256)?.byteLength ?? null,
  });

  return new Map<string, CloudDomainRoute>([
    [
      "task-list",
      async (projection, { statelessRoot, search }) => {
        const query = listQuery(search);
        const action = listAction(search);
        const settingsRow = await projection.getEntity("settings", SETTINGS_ID);
        const rootThreshold = resolveTaskRootThreshold(
          projectedTaskSettings({ getEntity: () => settingsRow }),
          {},
        ).threshold;
        const flat = action.depth === undefined;
        const validTree =
          (action.depth === "all" ||
            (typeof action.depth === "string" && /^\d+$/u.test(action.depth) && Number(action.depth) >= 1)) &&
          typeof action.parentTaskId === "string";
        let indexRead: Awaited<ReturnType<PgProjectionReadSession["readTaskIndex"]>> | undefined;
        let childCounts: Record<string, number> = {};
        if (flat || validTree) {
          const { depth: _depth, parentTaskId, ...actionFilters } = action;
          const indexQuery = flat
            ? {
                ...(query.status ? { status: query.status } : {}),
                ...actionFilters,
                ...(query.updatedAfter ? { updatedAfter: query.updatedAfter } : {}),
                ...(query.updatedBefore ? { updatedBefore: query.updatedBefore } : {}),
                ...(typeof parentTaskId === "string" ? { parentTaskId } : {}),
                limit: query.limit ?? DEFAULT_TASK_LIST_LIMIT,
                ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
                activePackagesOnly: true,
              }
            : { activePackagesOnly: true, subtreeRootTaskIds: [parentTaskId as string] };
          indexRead = await projection.readTaskIndex(indexQuery);
          if (flat) {
            const activeIds = indexRead.rows
              .filter((row) => row.packageDisposition === "active")
              .map((row) => row.taskId);
            childCounts = await projection.readTaskChildCounts(activeIds);
          }
        }
        const { payload } = taskListPayload(
          {
            readTaskIndex: () => indexRead!,
            readTaskChildCounts: () => childCounts,
            rootThreshold,
          },
          query,
          action,
          queryCodedError,
        );
        return withWorkspacePackagePaths(statelessRoot, payload);
      },
    ],
    [
      "tasks",
      async (projection, { statelessRoot, search }) => {
        const query = listQuery(search);
        const prefetch = createAsyncProjectionPrefetch(projection);
        const lifecycleQuery = { ...query, limit: query.limit ?? 500, decisionRelationsOnly: true };
        const presentationStatus = query.presentationStatus !== false;
        let lifecycleRows;
        if (lifecycleQuery.pinnedFirst === true) {
          lifecycleRows = (
            await prefetch.warm("list", { ...lifecycleQuery, presentationStatus, decisionRelationsOnly: true })
          ).rows;
        } else {
          const index = await prefetch.warm("readTaskIndex", { ...lifecycleQuery, presentationStatus });
          const taskIds = index.rows.map(({ taskId }) => taskId);
          const hydrated = await prefetch.warm("list", { taskIds, presentationStatus, decisionRelationsOnly: true });
          const byId = new Map(hydrated.rows.map((row) => [row.taskId, row] as const));
          lifecycleRows = taskIds.flatMap((taskId) => {
            const row = byId.get(taskId);
            return row === undefined ? [] : [row];
          });
        }
        const rowTaskIds = lifecycleRows.map(({ taskId }) => taskId);
        const taskRefs = rowTaskIds.map((taskId) => `task/${taskId}`);
        const narrow = query.presentationStatus === false;
        const dependencies = await prefetch.warm("readTaskDependencyClosure", taskRefs, undefined, narrow);
        await prefetch.warm("readTaskRelationsByTargets", taskRefs, "depends-on", narrow);
        const derives = await prefetch.warm("readTaskRelationsByTargets", taskRefs, "derives", narrow);
        await prefetch.warm("readTaskRelationsBySources", taskRefs, "awaits", narrow);
        const relatedTaskIds = [
          ...new Set([
            ...rowTaskIds,
            ...dependencies.rows.flatMap(({ sourceRef, targetRef }) =>
              [sourceRef, targetRef].flatMap((ref) => /^task\/([^/]+)$/u.exec(ref)?.[1] ?? []),
            ),
          ]),
        ];
        await prefetch.warm("readTaskStatuses", relatedTaskIds);
        const decisionIds = [
          ...new Set(derives.rows.flatMap(({ sourceRef }) => /^decision\/([^/]+)/u.exec(sourceRef)?.[1] ?? [])),
        ];
        await prefetch.warm("readDecisions", decisionIds, false);
        await prefetch.warm("readTaskRelationsBySources", taskRefs, "assigned-to", narrow);
        await prefetch.warm("getEntity", "settings", SETTINGS_ID);
        for (const row of lifecycleRows) {
          const digest = row.snapshot.task?.presetSnapshotDigest;
          if (digest) await prefetch.warm("readPresetSnapshot", digest);
          const cuts = currentExecutionCuts(row.snapshot);
          if (cuts.length === 1 && cuts[0]!.submission?.changedFiles?.length && row.snapshot.task?.taskId) {
            await prefetch.warm("read", row.snapshot.task.taskId);
          }
        }
        return makeTaskQueryReadModel({
          rootDir: statelessRoot,
          projection: prefetch.sync,
          readPinnedEntities: (pinQuery) => prefetch.sync.listPinnedEntities(pinQuery),
          ports: {},
          judgments: cloudTaskJudgments(prefetch.sync),
        }).guiTasks(query);
      },
    ],
    [
      "task-show",
      async (projection, { statelessRoot, search }) => {
        const taskId = requiredTaskId(search);
        const prefetch = createAsyncProjectionPrefetch(projection);
        let resolvedTaskId = taskId;
        await prefetch.warm("readTaskChildCounts", [resolvedTaskId]);
        let taskRead = await prefetch.warm("read", resolvedTaskId);
        await prefetch.warm("readProgress", resolvedTaskId);
        await prefetch.warm("getEntity", "settings", SETTINGS_ID);
        if (projectedTaskNotFound(taskRead, resolvedTaskId) !== null) {
          const index = await prefetch.warm("readTaskIndex");
          const prefixed = resolveUniquePrefix(
            resolvedTaskId,
            index.rows.map(({ taskId: candidate }) => candidate),
          );
          if (!prefixed.matched) {
            return taskShowFromProjection(
              statelessRoot,
              prefetch.sync,
              taskId,
              undefined,
              undefined,
              "include_done",
              {},
              {},
            );
          }
          resolvedTaskId = prefixed.id;
          await prefetch.warm("readTaskChildCounts", [resolvedTaskId]);
          taskRead = await prefetch.warm("read", resolvedTaskId);
          await prefetch.warm("readProgress", resolvedTaskId);
        }
        const presentationRead = await prefetch.warm("read", resolvedTaskId, true);
        await prefetch.warm("readRelationQuery", { source: `task/${resolvedTaskId}`, relationType: "assigned-to" });
        await prefetch.warm("readRelationQuery", {
          source: `task/${resolvedTaskId}`,
          relationType: "assigned-to",
          state: "active",
        });
        await warmTaskCompletion(prefetch, resolvedTaskId);
        if (presentationRead.snapshot.task) {
          await warmMaterializationState(prefetch, resolvedTaskId);
          if (presentationRead.snapshot.task.presetSnapshotDigest) {
            await prefetch.warm("readPresetSnapshot", presentationRead.snapshot.task.presetSnapshotDigest);
          }
        }
        await prefetch.warm("readEventList", {
          entity: `task/${resolvedTaskId}`,
          limit: taskReviewAttributionPolicy.defaultValue.pageLimit,
          revisionBound: taskRead.sourceRevision + 1,
        });
        await prefetch.warm("readLeaseIntervals", resolvedTaskId);
        return taskShowFromProjection(
          statelessRoot,
          prefetch.sync,
          taskId,
          undefined,
          undefined,
          "include_done",
          {},
          {},
        );
      },
    ],
    [
      "task-completion",
      async (projection, { statelessRoot, search }) => {
        const taskId = requiredTaskId(search);
        const prefetch = createAsyncProjectionPrefetch(projection);
        await warmTaskCompletion(prefetch, taskId);
        return readTaskCompletion(prefetch.sync, taskId, statelessRoot, undefined, {});
      },
    ],
    [
      "doc-list",
      async (projection, { search }) => {
        const { minimumRows, pageSizes } = storageReadPolicy.defaultValue;
        const prefix = search.get("prefix") ?? "";
        if (prefix.length > 512) throw fault(400, "invalid_command");
        const limit = optionalInteger(search, "limit", minimumRows, pageSizes.standard) ?? 100;
        const afterPath = optionalText(search, "afterPath", 512);
        const includeHistory = optionalBoolean(search, "includeHistory");
        const excludeTaskPackages = optionalBoolean(search, "excludeTaskPackages");
        const query = {
          prefix,
          limit,
          ...(afterPath === undefined ? {} : { afterPath }),
          ...(includeHistory === undefined ? {} : { includeHistory }),
          ...(excludeTaskPackages === undefined ? {} : { excludeTaskPackages }),
        };
        const read = await projection.readDocuments(query.prefix, {
          limit: query.limit,
          ...(query.afterPath === undefined ? {} : { afterPath: query.afterPath }),
          ...(query.includeHistory === undefined ? {} : { includeHistory: query.includeHistory }),
          ...(query.excludeTaskPackages === undefined ? {} : { excludeTaskPackages: query.excludeTaskPackages }),
        });
        return listCanonicalDocuments({ readDocuments: () => read }, query);
      },
    ],
    [
      "doc-show",
      async (projection, { repoId, statelessRoot, search, personId }) => {
        const rawPath = optionalText(search, "path", 512);
        if (rawPath === undefined) throw fault(400, "invalid_command");
        const raw = optionalBoolean(search, "raw");
        const offset = optionalInteger(search, "offset", 0, Number.MAX_SAFE_INTEGER);
        const length = optionalInteger(search, "length", 1, DOC_RANGE_MAX_BYTES);
        if ((offset === undefined) !== (length === undefined)) throw fault(400, "invalid_command");
        const contentSha256 = optionalText(search, "contentSha256", 128);
        const contentRevision = optionalInteger(search, "contentRevision", 0, Number.MAX_SAFE_INTEGER);
        if ((contentSha256 === undefined) !== (contentRevision === undefined)) throw fault(400, "invalid_command");
        let logical: string;
        try {
          logical = documentPath(rawPath);
        } catch {
          throw fault(400, "invalid_command");
        }
        const head = await projection.readCanonicalHead();
        const currentCut = canonicalLedgerCut(repoId, head);
        const omitDocumentBody = offset !== undefined;
        const prefetch = createAsyncProjectionPrefetch(projection);
        const activeRead = omitDocumentBody
          ? await projection.readDocumentWithoutBody(logical, false)
          : await projection.readDocument(logical);
        prefetch.set("readDocument", [logical], activeRead);
        const historyRead =
          activeRead.document !== null
            ? null
            : omitDocumentBody
              ? await projection.readDocumentWithoutBody(logical, true)
              : await projection.readDocumentHistory(logical);
        if (historyRead !== null) prefetch.set("readDocumentHistory", [logical], historyRead);
        const resolvedDocument = activeRead.document ?? historyRead?.document ?? null;
        if (activeRead.document !== null && activeRead.document.mediaType !== "text/markdown") {
          const taskId = await prefetch.warm("taskIdForDocumentPath", activeRead.document.path);
          if (taskId !== null) {
            const taskRead = await prefetch.warm("read", taskId);
            if (taskRead.snapshot.task) await warmMaterializationState(prefetch, taskId);
          }
        }
        const rangeChunks = new Map<string, Uint8Array | null>();
        let blobSize: number | null = null;
        const pinMatches =
          contentSha256 === undefined ||
          (resolvedDocument !== null &&
            contentSha256 === resolvedDocument.blobSha256 &&
            contentRevision === resolvedDocument.workspaceRevision);
        if (
          offset !== undefined &&
          length !== undefined &&
          resolvedDocument !== null &&
          resolvedDocument.policyId !== RAW_ARTIFACT_POLICY_ID &&
          pinMatches
        ) {
          const totalSize = Number(resolvedDocument.size);
          if (!isAcceptedContentVerified(resolvedDocument.blobSha256, totalSize)) {
            let chunkOffset = 0;
            while (chunkOffset < totalSize) {
              const chunkLength = Math.min(DOC_RANGE_MAX_BYTES, totalSize - chunkOffset);
              const bytes = await projection.readContentBlobRange(
                resolvedDocument.blobSha256,
                chunkOffset,
                chunkLength,
              );
              rangeChunks.set(`${chunkOffset}:${chunkLength}`, bytes);
              if (!bytes || bytes.byteLength === 0) break;
              chunkOffset += bytes.byteLength;
            }
          }
          const requestedKey = `${offset}:${length}`;
          if (!rangeChunks.has(requestedKey)) {
            rangeChunks.set(
              requestedKey,
              await projection.readContentBlobRange(resolvedDocument.blobSha256, offset, length),
            );
          }
          blobSize = await projection.readContentBlobSize(resolvedDocument.blobSha256);
        }
        const store = {
          currentCut: () => currentCut,
          readContentBlob: () => null,
          readEventAtRevision: () => null,
          readContentBlobRange: (sha256: string, rangeOffset: number, maxBytes: number) =>
            resolvedDocument !== null && sha256 === resolvedDocument.blobSha256
              ? (rangeChunks.get(`${rangeOffset}:${maxBytes}`) ?? null)
              : null,
          readContentBlobSize: (sha256: string) =>
            resolvedDocument !== null && sha256 === resolvedDocument.blobSha256 ? blobSize : null,
        };
        return readDocAction({
          action: {
            kind: "doc-show",
            path: logical,
            ...(raw === true ? { raw: true } : {}),
            ...(offset === undefined ? {} : { offset, length }),
            ...(contentSha256 === undefined ? {} : { contentSha256, contentRevision }),
          },
          binding: {
            actor: { principal: { personId }, executor: null },
            source: "remote_direct",
            repositoryReadAuthorized: true,
          },
          rootDir: statelessRoot,
          store,
          projection: prefetch.sync,
          nodeTaskMaterializationPolicy: "none",
          now: () => new Date().toISOString(),
        });
      },
    ],
    [
      "task-documents",
      async (projection, { search }) => {
        const taskId = requiredTaskId(search);
        const prefetch = createAsyncProjectionPrefetch(projection);
        const task = await prefetch.warm("read", taskId);
        if (task.status === "ready" && task.snapshot.task && task.packagePath) {
          await prefetch.warm("readDocuments", `${task.packagePath}/`);
          if (task.snapshot.task.taskClass === "work") {
            await prefetch.warm("readTaskIndex", { scopeRootTaskId: taskId });
            await prefetch.warm("readDocument", `${task.packagePath}/task_plan.md`);
          }
        }
        return listProjectedTaskDocuments(prefetch.sync, { taskId });
      },
    ],
    [
      "task-document",
      async (projection, { statelessRoot, search }) => {
        const taskId = requiredTaskId(search);
        const requested = optionalText(search, "path", 512);
        if (requested === undefined) throw fault(400, "invalid_command");
        const view = optionalText(search, "view", 32);
        const prefetch = createAsyncProjectionPrefetch(projection);
        const task = await prefetch.warm("read", taskId);
        const blobs = new Map<string, Uint8Array>();
        if (task.status === "ready" && task.snapshot.task && task.packagePath) {
          let logical: string;
          try {
            logical = documentPath(`${task.packagePath}/${requested}`);
          } catch {
            throw fault(400, "invalid_command");
          }
          const docRead = await prefetch.warm("readDocument", logical);
          if (requested === "artifacts/explainer.html" && task.snapshot.task.taskClass === "work") {
            await prefetch.warm("readTaskIndex", { scopeRootTaskId: taskId });
            await prefetch.warm("readDocument", `${task.packagePath}/task_plan.md`);
          }
          const doc = docRead.document;
          if (
            doc !== null &&
            doc.policyId === RAW_ARTIFACT_POLICY_ID &&
            Number(doc.size) <= TASK_DOCUMENT_INLINE_BYTES_MAX
          ) {
            const bytes = await projection.readContentBlob(doc.blobSha256);
            if (bytes !== null) blobs.set(doc.blobSha256, bytes);
          }
        }
        return readProjectedDocument(
          {
            rootDir: statelessRoot,
            projection: prefetch.sync,
            store: blobStoreOf(blobs),
          },
          {
            taskId,
            path: requested,
            ...(view === undefined ? {} : { view }),
          },
        );
      },
    ],
    [
      "squad-runs",
      async (projection, { search }) => {
        const { minimumRows, pageSizes } = storageReadPolicy.defaultValue;
        const since = optionalText(search, "since", 64);
        const query = optionalText(search, "query", 256);
        const limit = optionalInteger(search, "limit", minimumRows, pageSizes.standard);
        const personId = optionalText(search, "personId", 128);
        const nodeId = optionalText(search, "nodeId", 128);
        const payload = {
          ...(since === undefined ? {} : { since }),
          ...(query === undefined ? {} : { query }),
          ...(limit === undefined ? {} : { limit }),
          ...(personId === undefined ? {} : { personId }),
          ...(nodeId === undefined ? {} : { nodeId }),
        };
        return makeAsyncSquadCanonicalReader({
          projection,
          readResult: async () => {
            throw fault(503, "replica_unavailable");
          },
        }).list(payload);
      },
    ],
    [
      "squad-run",
      async (projection, { search }) => {
        const squadRunId = optionalText(search, "squadRunId", 128);
        if (squadRunId === undefined) throw fault(400, "invalid_squad_run_id");
        return makeAsyncSquadCanonicalReader({
          projection,
          readResult: async (ref) => {
            const sha = runtimeResultSha256(ref);
            const bytes = sha === null ? null : await projection.readContentBlob(sha);
            return readCanonicalRuntimeResult({ readContentBlob: () => bytes }, ref);
          },
        }).read(squadRunId);
      },
    ],
    [
      "squad-run-status",
      async (projection, { search }) => {
        const squadRunId = optionalText(search, "squadRunId", 128);
        if (squadRunId === undefined) throw fault(400, "invalid_squad_run_id");
        return makeAsyncSquadCanonicalReader({
          projection,
          readResult: async (ref) => {
            const sha = runtimeResultSha256(ref);
            const bytes = sha === null ? null : await projection.readContentBlob(sha);
            return readCanonicalRuntimeResult({ readContentBlob: () => bytes }, ref);
          },
        }).status(squadRunId);
      },
    ],
    [
      "schedules",
      async (projection, { repoId, search }) => {
        const scopePersonId = optionalText(search, "scopePersonId", 128);
        const filterPersonId = optionalText(search, "filterPersonId", 128);
        const filterNodeId = optionalText(search, "filterNodeId", 128);
        const hasScope = scopePersonId !== undefined || filterPersonId !== undefined || filterNodeId !== undefined;
        const prefetch = createAsyncProjectionPrefetch(projection);
        const scheduleRows = hasScope
          ? await prefetch.warm("listEntities", "schedule", true)
          : await prefetch.warm("listEntities", "schedule");
        await prefetch.warm("readTaskStatuses", []);
        await prefetch.warm("listEntities", "agent");
        await prefetch.warm("readScheduleEvents", undefined, 40);
        for (const row of scheduleRows) {
          const lastRun = (
            row.value as {
              readonly status?: { readonly lastRun?: { readonly runtimeSessionId?: unknown } | null };
            } | null
          )?.status?.lastRun;
          const sid =
            typeof lastRun?.runtimeSessionId === "string" && lastRun.runtimeSessionId ? lastRun.runtimeSessionId : null;
          if (sid !== null) {
            const session = await prefetch.warm("readRuntimeSession", sid);
            if (session) {
              await prefetch.warm("readRuntimeDispatch", session.runtimeSessionId, session.definitionSnapshotRef);
            }
          }
        }
        const selected = hasScope
          ? readCollaboratorSchedules(prefetch.sync, {
              ...(scopePersonId === undefined ? {} : { scopePersonId }),
              ...(filterPersonId === undefined ? {} : { filterPersonId }),
              ...(filterNodeId === undefined ? {} : { filterNodeId }),
            })
          : undefined;
        return readSchedulesGui(
          {
            mode: "remote-center",
            repoId,
            now: () => new Date().toISOString(),
            projection: prefetch.sync,
            ports: {
              admitAction: cloudScheduleActionFacet,
              runtimeInstances: () => [],
              defaultBackupRetention: DEFAULT_BACKUP_RETENTION,
            },
          },
          selected,
        );
      },
    ],
    [
      "schedule-runs",
      async (projection, { search }) => {
        const scheduleId = optionalText(search, "scheduleId", 256);
        if (scheduleId === undefined) throw fault(400, "invalid_command");
        const { minimumRows, pageSizes } = storageReadPolicy.defaultValue;
        const limit = optionalInteger(search, "limit", minimumRows, pageSizes.standard);
        const prefetch = createAsyncProjectionPrefetch(projection);
        const blobs = new Map<string, Uint8Array>();
        let outputEvents: Awaited<ReturnType<PgProjectionReadSession["readScheduleOutputEvents"]>> = [];
        const entity = await prefetch.warm("getEntity", "schedule", scheduleId);
        if (entity) {
          const eventsRead = await prefetch.warm("readScheduleEvents", scheduleId);
          const allSessionIds = new Set<string>();
          for (const event of eventsRead.events) {
            const payload = event.payload as
              | {
                  readonly schedule?: {
                    readonly status?: {
                      readonly activeRun?: { readonly runtimeSessionId?: unknown } | null;
                      readonly lastRun?: { readonly runtimeSessionId?: unknown } | null;
                    };
                  };
                }
              | undefined;
            for (const candidate of [
              payload?.schedule?.status?.activeRun?.runtimeSessionId,
              payload?.schedule?.status?.lastRun?.runtimeSessionId,
            ]) {
              if (typeof candidate === "string" && candidate) allSessionIds.add(candidate);
            }
          }
          outputEvents = await projection.readScheduleOutputEvents([...allSessionIds]);
          const boundedSessionIds = new Set<string>();
          scheduleRunReportRefs(
            {
              readScheduleEvents: () => eventsRead,
              readRuntimeSession: (sid) => {
                boundedSessionIds.add(sid);
                return null;
              },
            },
            scheduleId,
            limit,
          );
          for (const sid of boundedSessionIds) {
            const session = await prefetch.warm("readRuntimeSession", sid);
            const sha = session?.resultRef ? runtimeResultSha256(session.resultRef) : null;
            if (sha !== null && !blobs.has(sha)) {
              const bytes = await projection.readContentBlob(sha);
              if (bytes !== null) blobs.set(sha, bytes);
            }
          }
        }
        return readScheduleRuns(
          {
            projection: {
              getEntity: (kind, id) => prefetch.sync.getEntity(kind, id),
              readScheduleEvents: (id) => prefetch.sync.readScheduleEvents(id),
              readScheduleOutputEvents: () => outputEvents,
              readRuntimeSession: (sid) => prefetch.sync.readRuntimeSession(sid),
            },
            store: blobStoreOf(blobs),
          },
          scheduleId,
          limit,
        );
      },
    ],
  ]);
}

function cloudTaskJudgments(queries: TaskProjectionQueries) {
  return {
    closeout: (
      snapshot: Parameters<typeof closeoutReadiness>[0],
      availability: Parameters<typeof closeoutReadiness>[1],
      _gates: Parameters<typeof closeoutReadiness>[2],
      _delivery: Parameters<typeof closeoutReadiness>[3],
      rootDir?: string,
    ) =>
      closeoutReadiness(
        snapshot,
        availability,
        readEffectiveCloseoutGates(queries, snapshot),
        readCompletionDeliveryStatus(queries, snapshot, rootDir),
      ),
    blocking: blockingOf,
  };
}

function cloudScheduleActionFacet(actionKind: ScheduleGuiActionKind) {
  if (actionKind === "schedule-run-now") return scheduleActionFacet(false, "repo_mode_requires_center_ingress");
  return scheduleActionFacet(true, null);
}
