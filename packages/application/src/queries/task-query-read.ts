import { readTodos, readViewerTodos } from "./todo-read.ts";
import {
  describeSubmittedCloseoutAttention,
  projectTaskCloseoutActions,
  readCollaboratorAgenda,
  readCollaboratorTaskPage,
  readAttestationPool,
  type CollaboratorTaskScope,
} from "./collaborator-reads.ts";
import { cutReviewTargetKey, readCutReviewDispatchStates } from "./review-dispatch-failure-read.ts";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  reviewDispatchFailureWarning,
  blockingOf,
  todoIsOpen,
  closeoutReadiness,
  currentSubmittedExecutions,
  deriveRelationId,
  freshnessReasonOf,
  isTerminalDecisionState,
  isTerminalStatus,
  leaseIsEffective,
  parseAwaitsRequest,
  relationIsCurrent,
  releasedLeaseRestartNext,
  dispatchLifecycleSummary,
  dispatchLifecycleHasPendingWork,
  taskBoardPlacement,
  taskCapabilities,
  taskCompletionAction,
  taskCompletionNext,
  taskPhase,
  taskRisk,
  taskVisibility,
  workspaceTaskStatus,
  resolveHarnessLayout,
  reviewDispatchCommand,
  hasEffectiveReviewForExecution,
  type FreshnessReason,
  type FreshnessReasonInput,
  type ProjectionPage,
  type ProjectedExecution,
  type RelationGraphEdgeRow,
  type TaskProjection,
  type TaskProjectionListQuery,
  type TaskProjectionQueries,
  type TaskRelationProjectionRead,
  type TaskRelationNeighborhoodQuery,
  type TaskRelationQuery,
} from "@harness-anything/kernel";
import { hasApprovedReviewForExecution } from "@harness-anything/kernel/internal/domain/review.ts";
import {
  decisionReviewAwaitRationale,
  decisionReviewState,
  readDecisionReviewDispatches,
} from "./decision-review-read.ts";
import { dispatchStreamRelativePath } from "./task-query-paths.ts";
import { readRepositorySettings } from "./task-settings-read.ts";
import { taskDeliveryStage } from "./task-delivery-stage.ts";
import { presetSnapshotReader, taskWorkspaceView } from "./task-workspace-read.ts";
import type {
  AgendaAnsweredRow,
  AgendaAwaitsRow,
  AgendaDecisionRow,
  AgendaExecutionRow,
  AgendaPinnedEntityRow,
  AgendaRestartRow,
  AgendaRulingRow,
  AgendaTaskRow,
  AgendaWorkRef,
  DaemonAgendaResult,
  DaemonRelationGraphFacetPayload,
  DaemonRelationGraphFacetResult,
  DaemonRelationGraphEdgeRow,
  DaemonRelationGraphFullResult,
  DaemonTaskSnapshotListResult,
  ExecutionEvidenceProjection,
  TaskPlacementSupplement,
} from "./task-query-types.ts";
import { workRootOf, workspaceStructureFromProjection } from "./workspace-scope-read.ts";
import { attentionRegionWeights } from "./agenda-attention.ts";
import {
  findConcurrentTaskSurfaceOverlaps,
  MAX_OVERLAP_CANDIDATE_TASKS,
  type ConcurrentTaskSurfaceOverlapCandidate,
} from "./task-overlap-read.ts";
import { assignmentMatchesViewer, type AssignmentRelationLike } from "@harness-anything/kernel";
import { assignmentFromRelation } from "./task-assignment-read.ts";
import { buildAttentionItems } from "./agenda-attention-projection.ts";
import { readEscalationResolution } from "./task-escalation-context.ts";
import { latestPremiseReview, premiseReviewCommand } from "./premise-review.ts";
import { factRetirementAssessment, readCompletionContext } from "./task-completion-read.ts";
import { projectionCut, requireSameProjectionCut, type ProjectionCut } from "./projection-cut.ts";
import {
  decodeAgendaCursor,
  encodeAgendaCursor,
  renderAgendaSummary,
  type AgendaCursor,
  type AgendaCursorKey,
} from "./agenda-summary.ts";
import type { TaskCoreQueryPorts } from "./task-query-ports.ts";

type RuntimeDispatchHeader = {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly eventStreamRef: string;
  readonly agentId: string;
};

export interface TaskQueryReadModel {
  readonly agenda: (query?: AgendaQuery) => DaemonAgendaResult;
  readonly relationGraphNeighborhood: (query: TaskRelationNeighborhoodQuery) => DaemonRelationGraphFullResult;
  readonly relationGraphFacet: (query: DaemonRelationGraphFacetPayload) => DaemonRelationGraphFacetResult;
  readonly relationGraphPage: (query: TaskRelationQuery) => DaemonRelationGraphFullResult;
  readonly guiTasks: (
    query?: TaskProjectionListQuery,
    scope?: CollaboratorTaskScope,
    attestationOnly?: boolean,
  ) => DaemonTaskSnapshotListResult;
}
/** `principalId` is the reader's person; the daemon fills it from the read binding, never from the payload. */
export interface AgendaQuery {
  readonly limit?: number;
  readonly cursor?: string;
  readonly principalId?: string;
  readonly pinPersonId?: string;
  readonly scopePersonId?: string;
  readonly filterNodeId?: string;
  readonly nodeId?: string;
  readonly teamIds?: readonly string[];
  readonly ownerPersonId?: string;
  /** A work root task id; keeps that root and its subtree. */
  readonly work?: string;
  /** Only the four "waiting on you" buckets, read with lifecycle status (home aggregation). */
  readonly attentionOnly?: boolean;
}
export interface TaskQueryJudgments {
  readonly closeout: (
    ...args: [...Parameters<typeof closeoutReadiness>, rootDir?: string]
  ) => ReturnType<typeof closeoutReadiness>;
  /** Gathers the evidence a page of `closeout` verdicts will ask, so a host can answer it in batches. */
  readonly prepareCloseout?: (snapshots: readonly Parameters<typeof closeoutReadiness>[0][], rootDir: string) => void;
  /** Emits any deferred Git delivery-containment spec collected during `guiTasks`; returns true if deferred. */
  readonly flushDeferredCloseout?: (attestationOnly: boolean) => boolean;
  readonly blocking: typeof blockingOf;
}
export function makeTaskQueryReadModel(input: {
  readonly rootDir: string;
  readonly ports?: TaskCoreQueryPorts;
  readonly projection: TaskProjectionQueries;
  readonly readPinnedEntities: TaskProjection["listPinnedEntities"];
  readonly store?: { readonly readContentBlob: (sha256: string) => Uint8Array | null };
  readonly judgments: TaskQueryJudgments;
  readonly now?: () => Date;
}): TaskQueryReadModel {
  const { rootDir, projection, readPinnedEntities, judgments } = input,
    ports = input.ports ?? {},
    linkedWorktree = ports.linkedWorktree,
    readRuling = ports.readDispatchRuling ?? (() => null),
    readIncident = ports.readIncidentActionReceipt ?? (() => null),
    readReckoning = ports.readReckoningAgenda ?? (() => ({ items: [], reads: [] })),
    isolateRows = ports.isolateRows ?? (<T>(rows: readonly T[]) => ({ rows, invalidRows: [] as const })),
    closeout = judgments.closeout,
    blocking = judgments.blocking,
    now = input.now ?? (() => new Date());
  function relationGraphNeighborhood(query: TaskRelationNeighborhoodQuery): DaemonRelationGraphFullResult {
    return relationGraphFromRead(projection.readTaskRelationNeighborhood(query), "relation graph neighborhood");
  }
  function relationGraphFacet(query: DaemonRelationGraphFacetPayload): DaemonRelationGraphFacetResult {
    const emptyRows = { edges: [], coverageRows: [], factAnchors: [], facts: [], domainTypes: [] } as const;
    if (query.facet === "runtimeEdges") {
      return {
        ok: true,
        facet: "runtimeEdges",
        ...emptyRows,
        edges: runtimeDispatchEdges(projectedRuntimeHeaders(rootDir, projection)),
        warnings: [],
      };
    }
    if (query.facet === "edges") {
      const read = projection.readRelationQuery({
          ...(query.direction === undefined ? {} : { direction: query.direction }),
          limit: query.limit ?? 500,
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          ...(query.relationType === undefined ? {} : { relationType: query.relationType }),
          ...(query.state === undefined ? {} : { state: query.state }),
        }),
        edges = read.rows.map(withRelationCurrent);
      return {
        ok: true,
        facet: "edges",
        ...emptyRows,
        edges,
        page: read.page!,
        warnings: relationFacetWarnings(read.status),
        ...projectionCut(read),
      };
    }
    if (query.facet === "facts") {
      const read = projection.searchFacts({
          limit: query.limit ?? 500,
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        }),
        domainTypes = projection.listFactDomainTypes();
      return {
        ok: true,
        facet: "facts",
        page: read.page!,
        ...emptyRows,
        facts: read.facts.map((row) => ({
          anchor: row.ref,
          text: row.statement,
          category:
            row.memoryClass === "semantic"
              ? ("lesson" as const)
              : row.memoryClass === "procedural"
                ? ("progress" as const)
                : ("finding" as const),
          ...(row.taskId === undefined ? {} : { taskId: row.taskId }),
          // 归档态随行送达(dec_62CAE6CA):GUI 默认隐藏已归档 Fact,开关打开时
          // 也要能带标记显示 —— 过滤在消费端做,读面只负责如实携带。
          archived: row.archived === true,
        })),
        domainTypes: domainTypes.domainTypes,
        warnings: relationFacetWarnings(read.status === "ready" ? domainTypes.status : read.status),
        ...projectionCut(read),
      };
    }
    const read = projection.readDecisionGraph();
    return {
      ok: true,
      facet: "coverageRows",
      ...emptyRows,
      coverageRows: read.coverageRows.map((row) => {
        const fulfillment = row.fulfillment === "standing_policy" ? ("standing-policy" as const) : row.fulfillment;
        return withFreshnessReason({ ...row, fulfillment });
      }),
      warnings: relationFacetWarnings(read.status),
      ...projectionCut(read),
    };
  }
  /**
   * Blocking judgments for one lifecycle page: the graph reads (dependency
   * closure plus derives edges plus the statuses of every task those edges
   * touch) and the kernel blocking verdict over them. The wide guiTasks
   * assembly and the narrow agenda page read share this one implementation, so
   * agenda no longer pays for placement, decision scopes, or execution
   * evidence projection it never serves.
   */
  function readBlockingAssessments(taskIds: readonly string[], narrow = false) {
    const taskRefs = taskIds.map((taskId) => `task/${taskId}`),
      dependencies = projection.readTaskDependencyClosure(taskRefs, undefined, narrow),
      downstream = projection.readTaskRelationsByTargets(taskRefs, "depends-on", narrow),
      derives = projection.readTaskRelationsByTargets(taskRefs, "derives", narrow),
      awaits = projection.readTaskRelationsBySources(taskRefs, "awaits", narrow),
      edges = [...dependencies.rows, ...derives.rows, ...awaits.rows],
      downstreamByTaskId = new Map<string, number>(),
      relatedTaskIds = [
        ...new Set([
          ...taskIds,
          ...dependencies.rows.flatMap(({ sourceRef, targetRef }) =>
            [sourceRef, targetRef].flatMap((ref) => /^task\/([^/]+)$/u.exec(ref)?.[1] ?? []),
          ),
        ]),
      ],
      taskStatuses = projection.readTaskStatuses(relatedTaskIds),
      hardWarnings = [dependencies, derives, awaits]
        .flatMap(({ status }) => relationFacetWarnings(status))
        .filter(({ severity }) => severity === "hard-fail")
        .map(({ message }) => message),
      blockingTasks = taskStatuses.rows.flatMap((row) =>
        row.status === null ? [] : [{ taskId: row.taskId, status: row.status }],
      );
    for (const edge of downstream.rows)
      if (relationIsCurrent(edge) && edge.state === "active") {
        const taskId = /^task\/(.+)$/u.exec(edge.targetRef)?.[1];
        if (taskId) downstreamByTaskId.set(taskId, (downstreamByTaskId.get(taskId) ?? 0) + 1);
      }
    return {
      dependencies,
      downstream,
      derives,
      awaits,
      taskStatuses,
      edges,
      downstreamByTaskId,
      blockingByTaskId: new Map(
        blocking(blockingTasks, edges, {
          state: hardWarnings.length ? "error" : "ready",
          hardFailWarnings: hardWarnings,
        }).map((row) => [row.taskId, row]),
      ),
    };
  }
  /**
   * Select a bounded page from the scalar task index, then hydrate only those task ids.
   * The old path asked `list` to discover the page while also materializing snapshots and
   * incoming relations; that made a one-row GUI read pay for unrelated history.  The index
   * owns filtering and the cursor, while the second read is an explicit point set.
   */
  function boundedTaskList(
    query: TaskProjectionListQuery,
    scope?: CollaboratorTaskScope,
  ): ReturnType<TaskProjection["list"]> {
    // The index contract is task-id ordered. Pinned agenda pages use the list contract's
    // two-part (pinned, taskId) cursor, so keep that bounded SQL path instead of silently
    // changing the consumer's ordering and cursor shape.
    if (query.pinnedFirst === true)
      return projection.list({
        ...query,
        presentationStatus: query.presentationStatus !== false,
        decisionRelationsOnly: query.decisionRelationsOnly === true,
      });
    const indexQuery = { ...query, presentationStatus: query.presentationStatus !== false },
      index =
        scope === undefined
          ? projection.readTaskIndex(indexQuery)
          : readCollaboratorTaskPage(projection, indexQuery, scope),
      taskIds = index.rows.map(({ taskId }) => taskId),
      hydrated = projection.list({
        taskIds,
        presentationStatus: query.presentationStatus !== false,
        decisionRelationsOnly: query.decisionRelationsOnly === true,
      }),
      byId = new Map(hydrated.rows.map((row) => [row.taskId, row] as const));
    return {
      ...hydrated,
      // Keep the index's keyset order and page token. `list` is a point hydration read;
      // its own ordering must not silently change the index contract.
      rows: taskIds.flatMap((taskId) => {
        const row = byId.get(taskId);
        return row === undefined ? [] : [row];
      }),
      page: index.page ?? undefined,
      warnings: [...index.warnings, ...hydrated.warnings],
    };
  }
  function guiTasks(
    query: TaskProjectionListQuery = {},
    scope?: CollaboratorTaskScope,
    attestationOnly = false,
  ): DaemonTaskSnapshotListResult {
    // Aggregate readers that ask for the raw lifecycle status skip the presentation-status
    // derivation: that CASE walks each task's subtree, so filtering on it cannot be index-bounded
    // and would make a small page linear in the repository's task history.
    const lifecycleQuery = { ...query, limit: query.limit ?? 500, decisionRelationsOnly: true },
      lifecycle = boundedTaskList(lifecycleQuery, scope),
      readPresetSnapshot = presetSnapshotReader(projection),
      { authoredRoot } = resolveHarnessLayout(rootDir),
      { dependencies, downstream, derives, awaits, taskStatuses, blockingByTaskId } = readBlockingAssessments(
        lifecycle.rows.map(({ taskId }) => taskId),
        query.presentationStatus === false,
      ),
      decisionIds = [
        ...new Set(derives.rows.flatMap(({ sourceRef }) => /^decision\/([^/]+)/u.exec(sourceRef)?.[1] ?? [])),
      ],
      decisionRead = projection.readDecisions(decisionIds, false),
      assignmentRead = projection.readTaskRelationsBySources(
        lifecycle.rows.map(({ taskId }) => `task/${taskId}`),
        "assigned-to",
        query.presentationStatus === false,
      ),
      assignmentByTaskId = new Map(
        lifecycle.rows.map(
          (row) =>
            [
              row.taskId,
              assignmentRead.rows.find(
                ({ sourceRef, state }) => sourceRef === `task/${row.taskId}` && state === "active",
              ) ?? null,
            ] as const,
        ),
      ),
      cut = requireSameProjectionCut("task control surface", [
        lifecycle,
        dependencies,
        downstream,
        derives,
        awaits,
        taskStatuses,
        decisionRead,
        assignmentRead,
      ]),
      activeDerives = new Map<string, typeof derives.rows>();
    for (const edge of derives.rows)
      if (edge.state === "active" && edge.direction === "directed" && edge.relationType === "derives")
        activeDerives.set(edge.targetRef, [...(activeDerives.get(edge.targetRef) ?? []), edge]);
    const decisions = new Map(decisionRead.decisions.map((row) => [row.decisionId, row]));
    const snapshots = lifecycle.rows.map((row) => {
      const task = row.snapshot.task,
        assignment = assignmentByTaskId.get(row.taskId) ?? null;
      return task == null
        ? row.snapshot
        : {
            ...row.snapshot,
            task: { ...task, assignment: assignment === null ? null : assignmentFromRelation(assignment) },
          };
    });
    // One page asks its closeout evidence together; the per-row verdicts below read those answers.
    judgments.prepareCloseout?.(snapshots, rootDir);
    const result: Omit<DaemonTaskSnapshotListResult, "invalidRows"> = {
      ok: true,
      ...lifecycle,
      rows: lifecycle.rows.map((row, index) => {
        const task = row.snapshot.task,
          assignmentRevision = Math.max(
            row.workspaceRevision,
            ...assignmentRead.rows
              .filter(({ sourceRef }) => sourceRef === `task/${row.taskId}`)
              .map(({ workspaceRevision }) => workspaceRevision ?? 0),
          ),
          snapshot = snapshots[index]!,
          metadata = task?.metadata,
          disposition = taskPackageDisposition(task?.packageDisposition),
          derived = activeDerives.get(`task/${row.taskId}`) ?? [],
          scopes = derived
            .flatMap((edge) => {
              const id = /^decision\/([^/]+)/u.exec(edge.sourceRef)?.[1];
              return id ? [decisions.get(id)] : [];
            })
            .filter((value) => value !== undefined),
          origin: TaskPlacementSupplement["origin"] = disposition !== "active" ? "archival" : "native",
          placement: TaskPlacementSupplement = {
            productLines: [...new Set(scopes.flatMap((scope) => scope.appliesTo.productLines))].sort(),
            spawningDecisionIds: [
              ...new Set(
                derived.flatMap((edge) => {
                  const decisionId = /^decision\/([^/]+)/u.exec(edge.sourceRef)?.[1];
                  return decisionId === undefined ? [] : [decisionId];
                }),
              ),
            ].sort(),
            parentTaskId: metadata?.parentTaskId ?? null,
            origin,
            engine: "kernel/task-lifecycle/v1",
            packageDisposition: disposition,
            provenance: [
              { kind: "canonical-event" as const, ref: `task/${row.taskId}` },
              ...derived.map((edge) => ({ kind: "decision-relation" as const, ref: edge.relationId })),
            ],
          },
          snapshotAvailability = {
            consents: "known" as const,
            gateWitnesses: "known" as const,
          },
          blockingAssessment = blockingByTaskId.get(row.taskId) ?? {
            taskId: row.taskId,
            state: "unknown" as const,
            label: "unresolved" as const,
            blockers: [],
            warnings: ["task snapshot missing from blocking judgment"],
          },
          coordinationStatus = task
            ? workspaceTaskStatus({ status: task.status, blockingState: blockingAssessment.state })
            : ("unknown" as const),
          closeoutAssessment = projectTaskCloseoutActions(
            snapshot,
            snapshotAvailability,
            closeout(snapshot, snapshotAvailability, undefined, undefined, rootDir),
          ),
          deliveryStage = taskDeliveryStage({
            status: coordinationStatus,
            snapshot,
            closeout: closeoutAssessment,
            blocking: blockingAssessment,
            updatedAt: row.updatedAt,
          }),
          // dec_5B135F46 CH4: the board / visibility / capability judgments are the kernel's. This
          // read passes the row and the assessments it already has and returns what comes back.
          boardRow = {
            snapshot,
            blockingState: blockingAssessment.state,
            packageDisposition: disposition,
            origin,
            closeoutReadiness: closeoutAssessment.readiness,
          };
        return {
          ...row,
          assignmentRevision,
          coordinationStatus,
          snapshotAvailability,
          closeoutAssessment,
          blockingAssessment,
          deliveryStage,
          placement,
          snapshot,
          executionEvidence: snapshot.executions.map((execution) =>
            projectExecutionEvidence(row.taskId, execution, origin),
          ),
          board: taskBoardPlacement(boardRow),
          visibility: taskVisibility(boardRow),
          capabilities: taskCapabilities(boardRow),
          phase: taskPhase(boardRow),
          risk: taskRisk(boardRow),
          workspace: taskWorkspaceView(
            rootDir,
            row.snapshot.task,
            row.packagePath,
            readPresetSnapshot,
            authoredRoot,
            linkedWorktree,
          ),
        };
      }),
      ...cut,
    };
    const deferred = judgments.flushDeferredCloseout?.(attestationOnly) === true;
    const selected = attestationOnly && !deferred ? readAttestationPool(result) : result;
    return { ...selected, ...isolateRows(selected.rows) };
  }
  /**
   * Narrow agenda page read: the lifecycle page plus only the blocking
   * judgment each row needs. Deliberately skips everything the wide guiTasks
   * assembly builds and the agenda never serves (placement scopes and their
   * decision read, execution evidence ids, board/visibility/closeout) — the
   * agenda consumes snapshots and blocking assessments directly.
   */
  function readAgendaTaskPage(
    status: "active" | "submitted" | "blocked" | "planned" | "in_review",
    sourceLimit: number,
    pageCursor: string | undefined,
    scope: AgendaWorkScope,
    presentationStatus = true,
  ): AgendaSourcePage {
    // The attention-only aggregation reads lifecycle status: presentation status derives each
    // task's subtree and cannot be index-bounded, which would make a fixed-k home read scan the
    // repository's whole task history.
    const lifecycle = boundedTaskList({
        status,
        activePackagesOnly: true,
        limit: sourceLimit,
        pinnedFirst: true,
        presentationStatus,
        decisionRelationsOnly: true,
        ...(pageCursor ? { cursor: pageCursor } : {}),
        // --work narrows the page query itself, so a small limit returns that work's rows
        // instead of the repository's first page with the work's rows filtered away.
        ...(scope.members === null ? {} : { taskIds: [...scope.members] }),
      }),
      rows = lifecycle.rows,
      graph = readBlockingAssessments(
        rows.map(({ taskId }) => taskId),
        !presentationStatus,
      ),
      readPresetSnapshot = presetSnapshotReader(projection);
    return {
      page: lifecycle.page ?? null,
      status: lifecycle.status,
      rows: rows.map((row) => ({
        ...row,
        workspace: taskWorkspaceView(
          rootDir,
          row.snapshot.task,
          row.packagePath,
          readPresetSnapshot,
          null,
          linkedWorktree,
        ),
        work: scope.workOf(row.snapshot.task?.metadata?.parentTaskId ?? null),
        blockingAssessment: graph.blockingByTaskId.get(row.taskId) ?? {
          taskId: row.taskId,
          state: "unknown" as const,
          label: "unresolved" as const,
          blockers: [],
          warnings: ["task snapshot missing from blocking judgment"],
        },
        downstreamBlocked: graph.downstreamByTaskId.get(row.taskId) ?? 0,
      })),
      warnings: lifecycle.warnings,
      reads: [
        lifecycle,
        graph.dependencies,
        graph.downstream,
        graph.derives,
        graph.awaits,
        graph.taskStatuses,
        ...scope.reads,
      ],
    };
  }
  /**
   * A row's work is its nearest declared work ancestor, else its topmost ancestor — the dispatch causal
   * context's rule. --work keeps one root and its subtree.
   */
  function agendaWorkScope(workId: string | undefined): AgendaWorkScope {
    const works = new Map<string, AgendaWorkRef | null>(),
      subtree = workId === undefined ? null : workspaceStructureFromProjection(projection, { rootTaskId: workId });
    return {
      members: subtree === null ? null : new Set([subtree.root.taskId, ...subtree.memberTaskIds]),
      reads: subtree === null ? [] : [subtree],
      workOf: (parentTaskId) => {
        if (parentTaskId === null) return null;
        if (!works.has(parentTaskId)) works.set(parentTaskId, workRootOf(projection, parentTaskId));
        return works.get(parentTaskId)!;
      },
    };
  }
  function agenda(query: AgendaQuery = {}): DaemonAgendaResult {
    const attentionOnly = query.attentionOnly === true,
      scopedViewer = query.scopePersonId ?? (query.filterNodeId === undefined ? undefined : query.pinPersonId),
      personal =
        scopedViewer === undefined
          ? null
          : readCollaboratorAgenda(projection, {
              viewerPersonId: scopedViewer,
              ...(query.filterNodeId === undefined ? {} : { filterNodeId: query.filterNodeId }),
            }),
      todos = attentionOnly
        ? []
        : (personal?.todos ??
          (query.pinPersonId === undefined
            ? readTodos(projection)
            : readViewerTodos(projection, { viewerPersonId: query.pinPersonId })
          ).filter(todoIsOpen)),
      sourceLimit = query.limit ?? 100,
      cursor = query.cursor === undefined ? null : decodeAgendaCursor(query.cursor),
      workScope = agendaWorkScope(query.work),
      scope =
        personal === null
          ? workScope
          : {
              ...workScope,
              members: new Set(
                personal.tasks.flatMap(({ taskId }) =>
                  workScope.members === null || workScope.members.has(taskId) ? [taskId] : [],
                ),
              ),
            },
      scopedDecisionIds = personal === null ? null : new Set(personal.decisions.map(({ decisionId }) => decisionId)),
      readTaskPage = (status: "active" | "submitted" | "blocked" | "planned" | "in_review", key: AgendaCursorKey) =>
        cursor?.[key] === null || (attentionOnly && (status === "blocked" || status === "planned"))
          ? null
          : readAgendaTaskPage(status, sourceLimit, cursor?.[key] ?? undefined, scope, !attentionOnly),
      active = readTaskPage("active", "active"),
      blocked = readTaskPage("blocked", "blocked"),
      planned = readTaskPage("planned", "planned"),
      submitted = readTaskPage("submitted", "submitted"),
      inReview = readTaskPage("in_review", "inReview"),
      overlapCandidates = [active, submitted, inReview].flatMap((read) =>
        (read?.rows ?? []).flatMap((row) => {
          const task = row.snapshot.task;
          return task === null ||
            task.taskClass === "work" ||
            (task.status !== "active" && task.status !== "submitted" && task.status !== "in_review")
            ? []
            : [
                {
                  taskId: row.taskId,
                  title: task.title,
                  status: task.status,
                  taskClass: task.taskClass,
                  parentTaskId: task.metadata?.parentTaskId ?? null,
                  packagePath: row.packagePath,
                  snapshot: row.snapshot,
                },
              ];
        }),
      ),
      hasMoreOverlapCandidates = [active, submitted, inReview].some((read) => read?.page?.nextCursor != null),
      hasOverlapCursor = cursor?.active != null || cursor?.submitted != null || cursor?.inReview != null,
      scopedOverlapRead =
        query.work !== undefined && (hasMoreOverlapCandidates || hasOverlapCursor)
          ? (() => {
              const candidates: ConcurrentTaskSurfaceOverlapCandidate[] = [];
              const reads: ProjectionCut[] = [...scope.reads];
              let remaining = MAX_OVERLAP_CANDIDATE_TASKS + 1;
              let truncated = false;
              for (const status of ["active", "submitted", "in_review"] as const) {
                if (remaining === 0 || scope.members === null) break;
                const read = projection.readTaskIndex({
                  status,
                  activePackagesOnly: true,
                  limit: remaining,
                  decisionRelationsOnly: true,
                  taskIds: [...scope.members],
                });
                reads.push(read);
                remaining -= read.rows.length;
                truncated ||= read.page?.nextCursor != null;
                candidates.push(
                  ...read.rows.map((row) => ({
                    taskId: row.taskId,
                    title: row.title,
                    status: row.status as "active" | "submitted" | "in_review",
                    taskClass: row.taskClass,
                    parentTaskId: row.parentTaskId,
                    packagePath: row.packagePath,
                  })),
                );
              }
              truncated ||= candidates.length > MAX_OVERLAP_CANDIDATE_TASKS || remaining === 0;
              return {
                candidates: candidates.slice(0, MAX_OVERLAP_CANDIDATE_TASKS),
                truncated,
                reads,
              };
            })()
          : null,
      rescanOverlapCandidates =
        personal === null &&
        (query.work === undefined || scopedOverlapRead !== null) &&
        (hasMoreOverlapCandidates || scopedOverlapRead !== null) &&
        overlapCandidates.length < MAX_OVERLAP_CANDIDATE_TASKS,
      surfaceOverlapRead =
        overlapCandidates.length > 1 || hasMoreOverlapCandidates || scopedOverlapRead !== null
          ? rescanOverlapCandidates
            ? scopedOverlapRead === null
              ? findConcurrentTaskSurfaceOverlaps(projection)
              : findConcurrentTaskSurfaceOverlaps(projection, {
                  candidates: scopedOverlapRead.candidates,
                  truncated: scopedOverlapRead.truncated,
                  reads: scopedOverlapRead.reads,
                })
            : findConcurrentTaskSurfaceOverlaps(projection, {
                candidates: overlapCandidates,
                truncated: hasMoreOverlapCandidates,
                reads: [...(active?.reads ?? []), ...(submitted?.reads ?? []), ...(inReview?.reads ?? [])],
              })
          : null,
      decisions =
        attentionOnly || cursor?.decisions === null
          ? null
          : projection.listDecisionAgendaPage({
              state: "proposed",
              limit: sourceLimit,
              ...(cursor?.decisions ? { cursor: cursor.decisions } : {}),
            }),
      // Settings affect only proposed Decisions. Avoid requiring a settings row when this page has none,
      // which keeps historical event-only projections readable without inventing a policy fallback.
      decisionReviewRequirement = decisions?.decisions.length
        ? readRepositorySettings(projection).decisionReviewRequirement
        : null,
      // 「等你处理」只收指向读者本人的 active awaits 边(dec_DF67F23066BAFE444190A191B5/CH2)。
      awaits =
        cursor?.awaitingYou === null || query.principalId === undefined
          ? null
          : projection.readRelationQuery({
              target: `person/${query.principalId}`,
              relationType: "awaits",
              state: "active",
              limit: sourceLimit,
              ...(cursor?.awaitingYou ? { cursor: cursor.awaitingYou } : {}),
            }),
      // 「已答复,待你跟进」候选:读者本人提问的已退役 awaits 边——源实体归属在 SQL 内先于 LIMIT
      // 收窄,别人的边不会占满这一页;答复后源实体未再写入等其余判据仍在下方逐行收窄。
      answered =
        attentionOnly || cursor?.answeredForYou === null || query.principalId === undefined
          ? null
          : projection.readRelationQuery({
              relationType: "awaits",
              state: "retired",
              sourceOwnerPersonId: query.principalId,
              limit: sourceLimit,
              ...(cursor?.answeredForYou ? { cursor: cursor.answeredForYou } : {}),
            }),
      assignmentSources = [
        ...(active?.rows ?? []),
        ...(blocked?.rows ?? []),
        ...(planned?.rows ?? []),
        ...(submitted?.rows ?? []),
        ...(inReview?.rows ?? []),
      ]
        .map(({ taskId }) => `task/${taskId}`)
        .concat((decisions?.decisions ?? []).map(({ decisionId }) => `decision/${decisionId}`)),
      assignments =
        query.principalId === undefined
          ? null
          : projection.readTaskRelationsBySources(assignmentSources, "assigned-to", attentionOnly),
      workRoots = attentionOnly ? null : projection.readTaskIndex({ workRootsOnly: true, activePackagesOnly: true }),
      workRelations =
        workRoots === null || workRoots.rows.length === 0
          ? null
          : projection.readTaskRelationsBySources(
              workRoots.rows.map(({ taskId }) => `task/${taskId}`),
              "implements",
            ),
      unanchoredWorks = (workRoots?.rows ?? [])
        .filter(
          ({ taskId }) =>
            !workRelations?.rows.some(
              (edge) =>
                edge.sourceRef === `task/${taskId}` && edge.relationType === "implements" && relationIsCurrent(edge),
            ),
        )
        .map(({ taskId, title }) => ({ taskId, title })),
      reads = [
        ...(active?.reads ?? []),
        ...(surfaceOverlapRead?.reads ?? []),
        ...(blocked?.reads ?? []),
        ...(planned?.reads ?? []),
        ...(submitted?.reads ?? []),
        ...(inReview?.reads ?? []),
        ...(decisions === null ? [] : [decisions]),
        ...(awaits === null ? [] : [awaits]),
        ...(answered === null ? [] : [answered]),
        ...(assignments === null ? [] : [assignments]),
        ...(workRoots === null ? [] : [workRoots]),
        ...(workRelations === null ? [] : [workRelations]),
      ],
      assignmentFor = (sourceRef: string) => {
        if (query.principalId === undefined) return true;
        const relation = assignments?.rows.find(
          ({ sourceRef: candidate, state }) => candidate === sourceRef && state === "active",
        );
        return assignmentMatchesViewer(
          (relation as AssignmentRelationLike | undefined) ?? null,
          {
            personId: query.principalId,
            ...(query.nodeId === undefined ? {} : { nodeId: query.nodeId }),
            ...(query.teamIds === undefined ? {} : { teamIds: query.teamIds }),
          },
          query.ownerPersonId ?? sourceOwnerOf(sourceRef),
          now().toISOString(),
        );
      },
      // 「在飞」只收真有人在干的行:有效 lease,或当前 active execution 上还有未结算的
      // dispatch / 存活的 runtime。active execution 本身不代表有人;它留在 active 是为了
      // `ha task start` 能重连(见 kernel completion-readiness 的同一判定)。
      liveWorkerByTask = attentionOnly
        ? new Map<string, boolean>()
        : new Map<string, boolean>((active?.rows ?? []).map((row) => [row.taskId, hasLiveWorker(projection, row)])),
      activeStatus = active?.status ?? ("ready" as const),
      inFlight = attentionOnly
        ? []
        : (active?.rows ?? [])
            .filter((row) => leaseIsEffective(row.snapshot.lease) || liveWorkerByTask.get(row.taskId) === true)
            .map(agendaTaskRow)
            .sort(compareAgendaTasks),
      // lease 已失效(释放或过期)、execution 仍 active、且没有存活 worker:这是 owner 的下一步,
      // next 取 `ha task show` 使用的完整 completion 判定,不在 agenda 复制第二套优先级。
      pendingRestarts: {
        readonly taskId: string;
        readonly snapshot: AgendaSourceRow["snapshot"];
        readonly context: import("@harness-anything/kernel").CompletionReadinessContext;
        readonly rootDir: string;
        readonly basis: import("./deferred-delivery-completion.ts").CompletionDeliveryBasis;
      }[] = [],
      awaitingRestart = attentionOnly
        ? []
        : (active?.rows ?? [])
            .filter((row) => !leaseIsEffective(row.snapshot.lease) && !liveWorkerByTask.get(row.taskId))
            .flatMap((row) => {
              const restart = restartRow(projection, rootDir, activeStatus, row, ports, pendingRestarts);
              return restart === null ? [] : [restart];
            })
            .filter(({ taskId }) => assignmentFor(`task/${taskId}`))
            .sort(compareAgendaTasks),
      // 评审打回、球已回到使用者手里的那批:执行已关闭、lease 已失效,既不在飞也不待裁。
      awaitingRework = (active?.rows ?? [])
        .filter(
          (row) =>
            !leaseIsEffective(row.snapshot.lease) &&
            !row.snapshot.executions.some(({ state }) => state === "active") &&
            latestExecution(row.snapshot.executions)?.state === "changes_requested",
        )
        .filter(({ taskId }) => assignmentFor(`task/${taskId}`))
        .map(agendaTaskRow)
        .sort(compareAgendaTasks),
      waitingOnOthers = attentionOnly
        ? []
        : [
            ...(blocked?.rows ?? []),
            ...(planned?.rows ?? []).filter(({ blockingAssessment }) => blockingAssessment.state !== "clear"),
            ...(active?.rows ?? []).filter(({ blockingAssessment }) => blockingAssessment.state !== "clear"),
          ]
            .map(agendaTaskRow)
            .sort(compareAgendaTasks),
      dispatchable = attentionOnly
        ? []
        : (planned?.rows ?? [])
            .filter(({ blockingAssessment }) => blockingAssessment.state === "clear")
            .map(agendaTaskRow)
            .sort(compareAgendaTasks),
      unsubmittedDeliveries = attentionOnly ? [] : unsubmittedDeliveryAttentionRows(projection, active?.rows ?? []),
      stalled = attentionOnly
        ? []
        : (active?.rows ?? [])
            .filter(
              (row) =>
                !leaseIsEffective(row.snapshot.lease) &&
                !row.snapshot.executions.some(({ state }) => state === "active") &&
                now().getTime() - Date.parse(row.updatedAt) > 7 * 24 * 60 * 60 * 1_000,
            )
            .map(agendaTaskRow)
            .sort(compareAgendaTasks),
      // 三种「等你动手」按下一步动作分组(2026-09-20 业主裁定拆开):submitted 行 → 派审;
      // in_review 行 → 等评审/consent;decision 行 → 裁决。同一 execution 只落所属组,不再合并。
      // 无人值守派工裁决:从 lease 已交回的 active 行按 dispatch id 读 worker artifact 与
      // daemon decision receipt;不会为 agenda 引入一次全量派工读取。
      awaitingRuling = attentionOnly
        ? []
        : (() => {
            const rows = new Map<string, AgendaRulingRow>(),
              lifecycleOf = (dispatchId: string) =>
                dispatchLifecycleSummary(
                  projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] }),
                );
            for (const row of leaseReturnedRows([...(active?.rows ?? []), ...(blocked?.rows ?? [])]).filter(
              ({ taskId }) => assignmentFor(`task/${taskId}`),
            )) {
              const packagePath = row.packagePath;
              if (typeof packagePath === "string")
                for (const { path } of projection.readDocuments(`${packagePath}/artifacts/rulings/`).documents) {
                  if (!path.endsWith(".md") || path.endsWith(".resolution.md")) continue;
                  const dispatchId = path.slice(path.lastIndexOf("/") + 1, -".md".length),
                    resolved = readEscalationResolution(
                      projection.readDocument(`${packagePath}/artifacts/rulings/${dispatchId}.resolution.md`).document
                        ?.body ?? "",
                      dispatchId,
                      row.taskId,
                    ),
                    ruling = readRuling(
                      (relative) =>
                        relative === path ? (projection.readDocument(relative).document?.body ?? null) : null,
                      packagePath,
                      dispatchId,
                    ),
                    dispatch = ruling === null ? null : (projection.readRuntimeDispatchById(dispatchId)?.event ?? null);
                  if (
                    resolved !== null ||
                    ruling === null ||
                    dispatch === null ||
                    !dispatch.payload.executionId ||
                    lifecycleOf(dispatchId).policy?.canResolveRuling !== true
                  )
                    continue;
                  rows.set(dispatchId, {
                    taskId: row.taskId,
                    title: row.snapshot.task?.title ?? row.taskId,
                    work: row.work,
                    pinned: row.snapshot.task?.pinned ?? false,
                    dispatchId,
                    executionId: dispatch.payload.executionId,
                    attention: "question",
                    question: ruling.question,
                    options: ruling.options,
                    rulingPath: ruling.path,
                    askedAt: dispatch.payload.startedAt ?? dispatch.occurredAt,
                    blockingAssessment: row.blockingAssessment,
                  });
                }
              const seenDispatches = new Set<string>(),
                newestIteration = latestExecution(row.snapshot.executions)?.iteration ?? null;
              for (const execution of row.snapshot.executions) {
                // 终结派工的事故回执不进队列:所属 execution 已交付,或之后开了新一轮,这一轮的问题已被翻篇。
                if (execution.submission !== null) continue;
                if (newestIteration !== null && execution.iteration < newestIteration) continue;
                const roundDispatches = projection.readRuntimeDispatchesByTaskExecution(
                  row.taskId,
                  execution.executionId,
                );
                for (let index = 0; index < roundDispatches.length; index += 1) {
                  const { event: dispatch } = roundDispatches[index]!;
                  const dispatchId = dispatch.payload.dispatchId;
                  if (seenDispatches.has(dispatchId)) continue;
                  seenDispatches.add(dispatchId);
                  // 同一轮里之后还有派工(按台账追加序),这个事故已被接续动作翻篇。
                  if (index < roundDispatches.length - 1) continue;
                  const receipt = readIncident(rootDir, dispatchId);
                  if (
                    receipt === null ||
                    receipt.status === "claimed" ||
                    receipt.action !== "needs_attention" ||
                    receipt.attention === null ||
                    receipt.reason === null ||
                    !dispatch.payload.executionId ||
                    lifecycleOf(dispatchId).policy?.groupSettled !== true ||
                    lifecycleOf(dispatchId).nextDispatchId !== null
                  )
                    continue;
                  rows.set(dispatchId, {
                    taskId: row.taskId,
                    title: row.snapshot.task?.title ?? row.taskId,
                    work: row.work,
                    pinned: row.snapshot.task?.pinned ?? false,
                    dispatchId,
                    executionId: dispatch.payload.executionId,
                    attention: receipt.attention,
                    question: receipt.reason,
                    options: [],
                    askedAt: receipt.decidedAt,
                    blockingAssessment: row.blockingAssessment,
                  });
                }
              }
            }
            return [...rows.values()].sort((left, right) => left.askedAt.localeCompare(right.askedAt));
          })(),
      awaitingAdjudication: AgendaExecutionRow[] = awaitingExecutionRows(submitted?.rows ?? [], true)
        .filter(({ taskId }) => assignmentFor(`task/${taskId}`))
        .sort(compareAwaitingExecutions),
      submittedSourceByTask = new Map<string, AgendaSourceRow>((submitted?.rows ?? []).map((row) => [row.taskId, row])),
      pendingSubmitted: {
        readonly executionId: string;
        readonly taskId: string;
        readonly title: string;
        readonly snapshot: AgendaSourceRow["snapshot"];
        readonly context: import("@harness-anything/kernel").CompletionReadinessContext;
        readonly undischargedFactRefs: readonly string[];
        readonly rootDir: string;
        readonly basis: import("./deferred-delivery-completion.ts").CompletionDeliveryBasis;
      }[] = [],
      submittedCloseoutEntries = attentionOnly
        ? []
        : awaitingAdjudication.flatMap((row) => {
            const source = submittedSourceByTask.get(row.taskId);
            if (!source || typeof source.packagePath !== "string") return [];
            const context = readCompletionContext(
              projection,
              row.taskId,
              source.snapshot,
              submitted?.status ?? "ready",
              rootDir,
              undefined,
              ports,
            );
            if (context.projectionStatus !== "ready") return [];
            const { blocker } = taskCompletionNext(source.snapshot, context, row.executionId),
              next = taskCompletionAction(source.snapshot, context);
            const retirement =
              (blocker === null || context.deferredDelivery !== undefined) && context.closeoutGates?.factDisposition
                ? factRetirementAssessment(projection, row.taskId, [])
                : null;
            const undischargedFactRefs =
              retirement && !("unavailable" in retirement) ? retirement.undischarged.map(({ factRef }) => factRef) : [];
            if (context.deferredDelivery) {
              const { deferredDelivery, reviewDispatchFailures: _failures, ...plainContext } = context;
              pendingSubmitted.push({
                executionId: row.executionId,
                taskId: row.taskId,
                title: row.title,
                snapshot: source.snapshot,
                context: plainContext,
                undischargedFactRefs,
                rootDir: deferredDelivery.rootDir,
                basis: deferredDelivery.basis,
              });
            }
            return [
              [
                row.executionId,
                describeSubmittedCloseoutAttention({
                  taskId: row.taskId,
                  title: row.title,
                  completionBlockerCode: blocker?.code ?? null,
                  completionNextAction: blocker?.next.action ?? next?.action ?? null,
                  undischargedFactRefs: blocker === null ? undischargedFactRefs : [],
                }),
              ] as const,
            ];
          }),
      submittedCloseouts = new Map(submittedCloseoutEntries),
      submittedSummaryCloseouts = new Map(
        submittedCloseoutEntries.map(([executionId, detail]) => [executionId, detail.summaryHint] as const),
      ),
      underReview: AgendaExecutionRow[] = awaitingExecutionRows(inReview?.rows ?? [])
        .filter(({ taskId }) => assignmentFor(`task/${taskId}`))
        .sort(compareAwaitingExecutions),
      // The durable cut is the blocker: a missing/failed dispatch needs no separate mutable flag.
      // Reuse the application batch read so active detection and failure selection share one lifecycle lookup.
      undispatchedReviews = attentionOnly
        ? []
        : (() => {
            const targets = new Map(
                (inReview?.rows ?? []).flatMap(({ taskId, snapshot }) => {
                  const cuts = currentSubmittedExecutions(snapshot);
                  return cuts
                    .filter(
                      (execution) =>
                        !hasEffectiveReviewForExecution(snapshot.reviews, execution, snapshot.reviewDispositions),
                    )
                    .map((execution) => {
                      const recordedFailure = snapshot.task?.reviewDispatchFailure;
                      return [
                        cutReviewTargetKey(taskId, execution.executionId),
                        {
                          taskId,
                          execution,
                          ...(recordedFailure ? { recordedFailure } : {}),
                          command: reviewDispatchCommand(taskId, cuts.length > 1 ? execution.executionId : undefined),
                        },
                      ] as const;
                    });
                }),
              ),
              unreviewedCandidates = underReview.flatMap((row) => {
                const target = targets.get(cutReviewTargetKey(row.taskId, row.executionId));
                return target ? [{ row, target }] : [];
              }),
              cutStates = readCutReviewDispatchStates(
                projection,
                unreviewedCandidates.map(({ target }) => target),
              );
            return unreviewedCandidates.flatMap(({ row, target }) => {
              const state = cutStates.get(cutReviewTargetKey(row.taskId, row.executionId));
              if (state && state.activeDispatches.length > 0) return [];
              const failure = state?.latestFailure ?? null;
              return [
                {
                  taskId: row.taskId,
                  since: row.submittedAt,
                  title:
                    `${row.title} — CEO: required review has no active dispatch` +
                    (failure
                      ? `; ${reviewDispatchFailureWarning({ code: failure.code ?? "review_dispatch_failed", message: failure.reason })}`
                      : "") +
                    `; run ${target.command}.`,
                },
              ];
            });
          })(),
      // 形状信号:同一任务第二次 escalation 起,默认视为同一族问题(实测问句文本相似度分不出族:
      // task_9e275cf8 八次同族两两 0.02–0.20,别的任务不同族可达 0.42),由 CEO 的前提复核判定;
      // 晚于最近一次 escalation 的 continue/narrow 复核使其出列。
      shapeSignals = attentionOnly
        ? []
        : [active, blocked, submitted, inReview]
            .flatMap((page) => page?.rows ?? [])
            .filter(({ taskId }) => assignmentFor(`task/${taskId}`))
            .flatMap((row) => {
              const packagePath = row.packagePath;
              if (typeof packagePath !== "string") return [];
              const escalatedAt = projection
                .readDocuments(`${packagePath}/artifacts/rulings/`)
                .documents.flatMap(({ path }) => {
                  if (!path.endsWith(".md") || path.endsWith(".resolution.md")) return [];
                  const ruling = readRuling(
                    (relative) =>
                      relative === path ? (projection.readDocument(relative).document?.body ?? null) : null,
                    packagePath,
                    path.slice(path.lastIndexOf("/") + 1, -".md".length),
                  );
                  return ruling === null ? [] : [ruling.createdAt ?? ""];
                })
                .sort();
              if (escalatedAt.length < 2) return [];
              const since = escalatedAt.at(-1)!,
                reviewed = latestPremiseReview(projection, row.taskId, since);
              if (reviewed?.review.ok === true && reviewed.review.conclusion !== "stop") return [];
              return [
                {
                  taskId: row.taskId,
                  title: `${row.snapshot.task?.title ?? row.taskId} — 形状信号:${String(escalatedAt.length)} 次 escalation,先做前提复核再续返工`,
                  since: since || row.updatedAt,
                  next: premiseReviewCommand(row.taskId),
                },
              ];
            }),
      decisionSignals = (decisions?.decisions ?? [])
        .filter(({ decisionId }) => scopedDecisionIds === null || scopedDecisionIds.has(decisionId))
        .map((decision) => {
          if (decisionReviewRequirement === null) return { decision, signal: "ready" as const };
          const full = projection.readDecision(decision.decisionId).decision;
          if (!full) return { decision, signal: "ready" as const };
          const readiness = decisionReviewState(full, decisionReviewRequirement).acceptReviewReadiness;
          if (!readiness) return { decision, signal: "ready" as const };
          if (readiness.next.action === "override-review" || readiness.next.action === "respond-review")
            return { decision, signal: "awaitingOwner" as const };
          const running = readDecisionReviewDispatches({ rootDir, projection, decision: full }).filter(
            ({ reviewContentDigest, status }) =>
              reviewContentDigest === readiness.currentDigest && status === "running",
          );
          if (running.length > 0)
            return {
              decision,
              signal: "inProgress" as const,
              reviewers: running.map(({ dispatchId, reviewer, findingCount }) => ({
                dispatchId,
                reviewer,
                findingCount,
              })),
            };
          return {
            decision,
            signal: readiness.next.action === "dispatch-review" ? ("needsReview" as const) : ("ready" as const),
          };
        }),
      decisionRow = ({ decision }: (typeof decisionSignals)[number]): AgendaDecisionRow => ({
        decisionId: decision.decisionId,
        title: decision.title,
        riskTier: decision.riskTier,
        urgency: decision.urgency,
        proposedAt: decision.proposedAt,
      }),
      sortDecisions = <Row extends AgendaDecisionRow>(rows: Row[]) =>
        rows.sort((left, right) => left.decisionId.localeCompare(right.decisionId)),
      decisionReviewInProgress = sortDecisions(
        decisionSignals.flatMap((signal) =>
          signal.signal === "inProgress" ? [{ ...decisionRow(signal), reviewers: signal.reviewers }] : [],
        ),
      ),
      awaitingDecisionReview = sortDecisions(
        decisionSignals.filter(({ signal }) => signal === "needsReview").map(decisionRow),
      ),
      awaitingDecision = sortDecisions(
        decisionSignals
          .filter(({ signal, decision }) => signal === "ready" && assignmentFor(`decision/${decision.decisionId}`))
          .map(decisionRow),
      ),
      awaitingYou: AgendaAwaitsRow[] = (awaits?.rows ?? []).filter(relationIsCurrent).flatMap((edge) => {
        const request = parseAwaitsRequest(edge.rationale),
          relation = projection.readRelationEdge(edge.relationId);
        // 终态源的提问已随源实体收口(任务做完/取消、决策已裁决),不再等读者处理。
        if (request === null || relation === null || sourceIsTerminal(edge.sourceRef)) return [];
        const source = resolveEntitySummary(edge.sourceRef);
        // A fresh continuation is offered for the implementation phase. Resume
        // targets come from the separate dispatch projection on the selected row.
        const wakeTaskId =
          source.kind === "task" && ["planned", "active", "blocked"].includes(source.status)
            ? edge.sourceRef.slice("task/".length)
            : undefined;
        return [
          {
            relationId: edge.relationId,
            relationRevision: relation.workspaceRevision,
            sourceRef: edge.sourceRef,
            title: source.title,
            status: source.status,
            ...(wakeTaskId ? { wakeTaskId } : {}),
            personId: edge.targetRef.slice("person/".length),
            ...request,
            askedAt: relation.entity.createdAt,
            askedBy: actorLabel(relation.entity.provenance.actor),
          },
        ];
      }),
      answeredForYou: AgendaAnsweredRow[] = (answered?.rows ?? []).flatMap((edge) => {
        const request = parseAwaitsRequest(edge.rationale),
          relation = projection.readRelationEdge(edge.relationId),
          answer = relation?.entity.retirementReason;
        // 被 replace 退役的边不是答复;源实体在答复所在 revision 之后有任何写入即视为已跟进。
        if (request === null || relation === null || answer === undefined || relation.entity.replacedBy) return [];
        // 评审提醒随 Decision 的评审状态撤边,撤边不是答复。
        if (
          edge.sourceRef.startsWith("decision/") &&
          edge.rationale === decisionReviewAwaitRationale(edge.sourceRef.slice("decision/".length))
        )
          return [];
        // 终态源不会再有「答复之后的下一次写入」,这条答复没有跟进对象。
        if (sourceIsTerminal(edge.sourceRef)) return [];
        if (sourceOwnerOf(edge.sourceRef) !== query.principalId) return [];
        const sourceVersion = projection.readEntityVersionWitness(edge.sourceRef).currentVersion;
        if (typeof sourceVersion !== "number" || sourceVersion > relation.workspaceRevision) return [];
        const source = resolveEntitySummary(edge.sourceRef);
        return [
          {
            relationId: edge.relationId,
            sourceRef: edge.sourceRef,
            title: source.title,
            status: source.status,
            personId: edge.targetRef.slice("person/".length),
            ...request,
            answer,
            answeredAt: relation.entity.updatedAt,
            answeredBy: actorLabel(relation.entity.provenance.actor),
          },
        ];
      }),
      reckoning = attentionOnly ? { items: [], reads: [] } : readReckoning({ projection, store: input.store }),
      allPinnedEntities = attentionOnly
        ? []
        : (personal?.pinnedEntities ?? readPinnedEntities(query.pinPersonId)).map(resolvePinnedEntity),
      pinnedEntities = allPinnedEntities.slice(0, sourceLimit),
      pinnedEntityOverflow = Math.max(0, allPinnedEntities.length - pinnedEntities.length),
      nextState: AgendaCursor = {
        active: active?.page?.nextCursor ?? null,
        blocked: blocked?.page?.nextCursor ?? null,
        planned: planned?.page?.nextCursor ?? null,
        submitted: submitted?.page?.nextCursor ?? null,
        inReview: inReview?.page?.nextCursor ?? null,
        decisions: decisions?.page.nextCursor ?? null,
        awaitingYou: awaits?.page?.nextCursor ?? null,
        answeredForYou: answered?.page?.nextCursor ?? null,
      },
      nextCursor = Object.values(nextState).some((value) => value !== null) ? encodeAgendaCursor(nextState) : null,
      cut = requireSameProjectionCut("review queue", [
        ...(reads.length === 0 ? [projection.readRelationQuery({ limit: 1 })] : reads),
        ...reckoning.reads,
      ]),
      warningCodes = [
        ...new Set([active, blocked, planned, submitted, inReview].flatMap((read) => read?.warnings ?? [])),
      ],
      warnings: DaemonAgendaResult["warnings"] = warningCodes.map((code) => ({
        code,
        source: "generated-cache",
        severity: "warning",
        message: "The agenda projection cache was rebuilt from canonical events.",
      })),
      attentionItems = buildAttentionItems({
        now: now().toISOString(),
        awaitingYou,
        answeredForYou,
        awaitingRuling,
        awaitingRework,
        awaitingAdjudication,
        submittedCloseouts,
        awaitingDecision,
        waitingOnOthers,
        stalled,
        auditFindings: reckoning.items,
        unsubmittedDeliveries,
        undispatchedReviews,
        shapeSignals,
        sourceRows: [active, blocked, planned, submitted, inReview].flatMap((page) => page?.rows ?? []),
      }),
      regionWeights = attentionRegionWeights(attentionItems, {
        running: inFlight.length,
        review:
          awaitingAdjudication.length +
          underReview.length +
          decisionReviewInProgress.length +
          awaitingDecisionReview.length +
          awaitingDecision.length,
        queue: pinnedEntities.length,
        worksNeedingAttention: new Set(
          attentionItems.flatMap((item) => (item.workTaskId === null ? [] : [item.workTaskId])),
        ).size,
      });
    if (pendingSubmitted.length > 0 || pendingRestarts.length > 0) {
      const assignedRestartIds = new Set(awaitingRestart.map(({ taskId }) => taskId));
      ports.deferDelivery?.({
        kind: "agenda",
        summaryExtras: {
          unanchoredWorks,
          undispatchedReviews,
          shapeSignals,
          ...(surfaceOverlapRead && surfaceOverlapRead.overlaps.length > 0
            ? { surfaceOverlaps: surfaceOverlapRead.overlaps }
            : {}),
          ...(surfaceOverlapRead?.truncated ? { surfaceOverlapsTruncated: true } : {}),
          existingSummaryCloseouts: [...submittedSummaryCloseouts.entries()],
        },
        pendingSubmitted,
        pendingRestarts: pendingRestarts.filter(({ taskId }) => assignedRestartIds.has(taskId)),
      });
    }
    return {
      schema: "daemon.agenda/v1",
      ok: true,
      command: "agenda",
      ...cut,
      pinnedEntities,
      pinnedEntityOverflow,
      todos,
      awaitingYou,
      answeredForYou,
      attentionItems,
      regionWeights,
      inFlight,
      ...(surfaceOverlapRead && surfaceOverlapRead.overlaps.length > 0
        ? { surfaceOverlaps: surfaceOverlapRead.overlaps }
        : {}),
      ...(surfaceOverlapRead?.truncated ? { surfaceOverlapsTruncated: true } : {}),
      stalled,
      awaitingRestart,
      awaitingRework,
      awaitingAdjudication,
      underReview,
      decisionReviewInProgress,
      awaitingDecisionReview,
      awaitingDecision,
      awaitingRuling,
      waitingOnOthers,
      dispatchable,
      page: { sourceLimit, cursor: query.cursor ?? null, nextCursor },
      warnings,
      summary: renderAgendaSummary({
        pinnedEntities,
        pinnedEntityOverflow,
        todos,
        awaitingYou,
        answeredForYou,
        attentionItems,
        inFlight,
        ...(surfaceOverlapRead && surfaceOverlapRead.overlaps.length > 0
          ? { surfaceOverlaps: surfaceOverlapRead.overlaps }
          : {}),
        ...(surfaceOverlapRead?.truncated ? { surfaceOverlapsTruncated: true } : {}),
        awaitingRestart,
        awaitingRework,
        awaitingAdjudication,
        underReview,
        decisionReviewInProgress,
        awaitingDecisionReview,
        awaitingDecision,
        awaitingRuling,
        unanchoredWorks,
        undispatchedReviews,
        shapeSignals,
        submittedCloseouts: submittedSummaryCloseouts,
        waitingOnOthers,
        dispatchable,
      }),
    };
  }
  /** 源实体的归属人:task 的创建者、decision 的提案者;「待你跟进」按它判定读者是不是提问方。 */
  function sourceOwnerOf(ref: string): string | undefined {
    const parsed = /^(task|decision)\/(.+)$/u.exec(ref);
    if (parsed?.[1] === "task") return projection.read(parsed[2]!).snapshot.task?.createdBy.principal.personId;
    if (parsed?.[1] === "decision")
      return projection.readDecision(parsed[2]!, false).decision?.proposer.principal.personId;
    return undefined;
  }
  /** 终态源没有下一次写入:task done/cancelled、裁决已出的 decision(kernel 单点终态判定)。
   *  「等你处理/已答复待跟进」的出列判据等的是源实体的下一次写入,终态源永远等不到。 */
  function sourceIsTerminal(ref: string): boolean {
    const parsed = /^(task|decision)\/(.+)$/u.exec(ref);
    if (parsed?.[1] === "task") {
      const status = projection.read(parsed[2]!).snapshot.task?.status;
      return status !== undefined && isTerminalStatus(status);
    }
    if (parsed?.[1] === "decision") {
      const state = projection.readDecision(parsed[2]!, false).decision?.state;
      return state !== undefined && isTerminalDecisionState(state);
    }
    return false;
  }
  function resolvePinnedEntity(row: ReturnType<TaskProjection["listPinnedEntities"]>[number]): AgendaPinnedEntityRow {
    const entity = resolveEntitySummary(row.entityRef);
    return {
      ref: row.entityRef,
      kind: entity.kind,
      title: entity.title,
      status: entity.status,
      pinnedAt: row.pinnedAt,
      personIds: entity.personIds ?? [row.pinnedBy],
    };
  }
  function resolveEntitySummary(ref: string): {
    readonly kind: string;
    readonly title: string;
    readonly status: string;
    readonly personIds?: readonly string[];
  } {
    const parsed = /^([^/]+)\/(.+)$/u.exec(ref),
      kind = parsed?.[1] ?? "entity",
      id = parsed?.[2] ?? ref;
    if (kind === "task") {
      const task = projection.read(id).snapshot.task;
      return { kind, title: task?.title ?? id, status: task?.status ?? "unknown" };
    }
    if (kind === "decision") {
      const decision = projection.readDecision(id, false).decision;
      return {
        kind,
        title: decision?.title ?? id,
        status: decision?.state ?? "unknown",
        personIds:
          decision === null
            ? []
            : [
                ...new Set([
                  decision.proposer.principal.personId,
                  ...(decision.arbiter ? [decision.arbiter.principal.personId] : []),
                ]),
              ],
      };
    }
    const entity = projection.getEntity(kind, id),
      value = entity?.value;
    return {
      kind,
      title: typeof value?.title === "string" ? value.title : id,
      status: typeof value?.state === "string" ? value.state : (entity?.freshness ?? "current"),
    };
  }
  /**
   * Narrow relation graph read: one indexed page of converged event-backed
   * edges plus only the fact anchors and rows those edges touch, and coverage
   * rows restricted to the decisions the page references. Explicitly scoped to
   * event-backed truth; the unparameterized read calls this same relation query
   * authority with an empty filter, so query shape cannot change the truth set.
   */
  function relationGraphPage(query: TaskRelationQuery): DaemonRelationGraphFullResult {
    return relationGraphFromRead(projection.readRelationQuery(query), "relation graph page");
  }
  function relationGraphFromRead(page: TaskRelationProjectionRead, label: string): DaemonRelationGraphFullResult {
    const refs = new Set(page.rows.flatMap((edge) => [edge.sourceRef, edge.targetRef])),
      factRefs = [...refs].filter((ref) => ref.startsWith("fact/")),
      facts = projection.searchFacts({ refs: factRefs }),
      factAnchors = projection.readFactAnchors(factRefs),
      decisionRefs = [...refs].filter((ref) => ref.startsWith("decision/")),
      decisions = projection.readDecisionCoverage([
        ...new Set(decisionRefs.flatMap((ref) => /^decision\/([^/]+)/u.exec(ref)?.[1] ?? [])),
      ]),
      cut = requireSameProjectionCut(label, [page, facts, factAnchors, decisions]),
      coverageRows = decisions.coverageRows.filter((row) =>
        decisionRefs.some((ref) => row.decisionRef === ref || row.claimRef === ref),
      );
    const servedCoverage = coverageRows.map((row) => {
      const fulfillment = row.fulfillment === "standing_policy" ? ("standing-policy" as const) : row.fulfillment;
      return withFreshnessReason({ ...row, fulfillment });
    });
    const servedFacts = facts.facts.map((row) => ({
      schema: "task-fact-row/v1" as const,
      ref: row.ref,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      factId: row.factId,
      statement: row.statement,
      source: row.evidenceSource,
      observedAt: row.observedAt,
      confidence: row.confidence,
      memoryClass: row.memoryClass,
      memoryTags: row.memoryTags,
      provenance: relationProvenance(row.provenance),
      liveness: row.state,
      invalidated: row.invalidated,
      archived: row.archived,
    }));
    return {
      ok: true,
      edges: page.rows.map(withRelationCurrent),
      coverageRows: servedCoverage,
      factAnchors: factAnchors.rows,
      facts: servedFacts,
      warnings: relationFacetWarnings(cut.status),
      ...cut,
      ...(page.page ? { page: page.page } : {}),
      ...("truncated" in page && page.truncated === true ? { truncated: true } : {}),
    };
  }
  return Object.freeze({ agenda, relationGraphNeighborhood, relationGraphFacet, relationGraphPage, guiTasks });
}

function projectedRuntimeHeaders(rootDir: string, projection: TaskProjectionQueries): RuntimeDispatchHeader[] {
  return projection.readRuntimeDispatchAgentTaskEdges().map((edge) => ({
    dispatchId: edge.dispatchId,
    taskId: edge.taskId,
    eventStreamRef: `file:${dispatchStreamRelativePath(rootDir, edge.dispatchId)}`,
    agentId: edge.agentId,
  }));
}
/**
 * `repo.triadic.relationGraph {facet:"runtimeEdges"}` — the agent→task dispatch edges.
 *
 * The entity registry declares no relation projection between the runtime plane and
 * tasks, so the ledger holds no authored relation event to read; the only record that
 * carries agent and task on the same row is the dispatch stream header. This is the
 * whole derivation: one (agent, task) pair per edge, `dispatches`, origin generated.
 * Schedule→agent is *not* derived here — the Schedule definition already states its
 * target, and the renderer reads it with the Schedule rows it already has.
 */
export function runtimeDispatchEdges(
  headers: ReadonlyArray<RuntimeDispatchHeader>,
): readonly DaemonRelationGraphEdgeRow[] {
  const rows = new Map<string, RelationGraphEdgeRow>();
  for (const header of headers) {
    if (!header.agentId || !header.taskId) continue;
    const sourceRef = `agent/${header.agentId}`,
      targetRef = `task/${header.taskId}`,
      relationId = deriveRelationId({
        source: sourceRef,
        target: targetRef,
        type: "dispatches",
        direction: "directed",
      });
    if (rows.has(relationId)) continue;
    rows.set(relationId, {
      relationId,
      workspaceRevision: null,
      sourceRef,
      targetRef,
      relationType: "dispatches",
      direction: "directed",
      strength: "strong",
      origin: "generated",
      state: "active",
      targetObservedVersion: null,
      currentTargetVersion: null,
      freshness: "suspect",
      rationale: "Agent dispatch record",
      ownerRef: sourceRef,
      sourcePath: header.eventStreamRef.replace(/^file:/u, ""),
      recordIndex: 0,
    });
  }
  return [...rows.values()]
    .map(withRelationCurrent)
    .sort((left, right) => left.relationId.localeCompare(right.relationId));
}

function withRelationCurrent<T extends RelationGraphEdgeRow>(row: T): T & { readonly current: boolean } {
  return { ...row, current: relationIsCurrent(row) };
}

function relationFacetWarnings(status: "ready" | "pending") {
  return status === "ready"
    ? []
    : [
        {
          code: "relation_truth_unavailable" as const,
          source: "generated-cache" as const,
          severity: "hard-fail" as const,
          message: "Event-backed relation truth has not reached the canonical source revision.",
          repairHint: "Retry after the rebuild projection catches up.",
        },
      ];
}
/**
 * `task.packageDisposition` read conclusion: a task whose history never stated a disposition (imported
 * before the importer defaulted it) reads as active, as the generated package_disposition column does.
 * Applied here, not in the projection snapshot, so replay and write-side comparisons keep the event bytes.
 */
export function taskPackageDisposition(
  disposition: "active" | "archived" | "tombstoned" | undefined,
): "active" | "archived" | "tombstoned" {
  return disposition ?? "active";
}
/** Attach the kernel's uncovered-cause classification so consumers never re-derive it. */
function withFreshnessReason<T extends FreshnessReasonInput>(row: T): T & { freshnessReason?: FreshnessReason } {
  const reason = freshnessReasonOf(row);
  return reason === null ? row : { ...row, freshnessReason: reason };
}
function relationProvenance(
  value: readonly { readonly runtime: string; readonly sessionId: string | null; readonly boundAt: string }[],
): readonly { readonly runtime: string; readonly sessionId: string; readonly boundAt: string }[] {
  return value.flatMap((entry) =>
    entry.sessionId === null ? [] : [{ runtime: entry.runtime, sessionId: entry.sessionId, boundAt: entry.boundAt }],
  );
}
function evidenceSubstrate(locator: string): "repository-path" | "uri" | "canonical-event" | "opaque" {
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(locator)) return "uri";
  if (locator.startsWith("event:")) return "canonical-event";
  if (!path.isAbsolute(locator) && !locator.split("/").includes("..") && /^[A-Za-z0-9._/-]+$/u.test(locator))
    return "repository-path";
  return "opaque";
}
function projectExecutionEvidence(
  taskId: string,
  execution: ProjectedExecution,
  taskOrigin: TaskPlacementSupplement["origin"],
): ExecutionEvidenceProjection {
  if (execution.schema === "archived-execution/v1")
    return {
      executionId: execution.executionId,
      origin: "archival",
      outputs: execution.outputs.map((output, index) => ({
        evidenceId: `evidence_${createHash("sha256").update(`${taskId}\0${execution.executionId}\0${index}\0${output.migratedFrom}`).digest("hex").slice(0, 24)}`,
        locator: output.locator,
        substrate: output.substrate,
        checkerReceiptRef: output.checkerReceiptRef,
        checkerResult: output.checkerResult,
      })),
    };
  return {
    executionId: execution.executionId,
    origin: taskOrigin === "archival" ? "archival" : "native",
    outputs: (execution.submission?.outputs ?? []).map((locator, index) => ({
      evidenceId: `evidence_${createHash("sha256").update(`${taskId}\0${execution.executionId}\0${index}\0${locator}`).digest("hex").slice(0, 24)}`,
      locator,
      substrate: evidenceSubstrate(locator),
      checkerReceiptRef: null,
      checkerResult: "unknown",
    })),
  };
}
type AgendaSourceRow = ReturnType<TaskProjection["list"]>["rows"][number] & {
  readonly work: AgendaWorkRef | null;
  readonly blockingAssessment: DaemonTaskSnapshotListResult["rows"][number]["blockingAssessment"];
  readonly workspace: AgendaTaskRow["workspace"];
  readonly downstreamBlocked: number;
};
type AgendaWorkScope = {
  readonly members: ReadonlySet<string> | null;
  readonly reads: readonly ProjectionCut[];
  readonly workOf: (parentTaskId: string | null) => AgendaWorkRef | null;
};
type AgendaSourcePage = {
  readonly page: ProjectionPage | null;
  readonly status: ReturnType<TaskProjection["list"]>["status"];
  readonly rows: readonly AgendaSourceRow[];
  readonly warnings: ReturnType<TaskProjection["list"]>["warnings"];
  readonly reads: readonly ProjectionCut[];
};
function actorLabel(actor: {
  readonly principal: { readonly personId: string };
  readonly executor: { readonly id: string } | null;
}) {
  return actor.executor?.id ?? actor.principal.personId;
}
function agendaTaskRow(row: AgendaSourceRow): AgendaTaskRow {
  const task = row.snapshot.task!;
  return {
    taskId: row.taskId,
    title: task.title,
    work: row.work,
    status: task.status,
    pinned: task.pinned,
    updatedAt: row.updatedAt,
    leaseExecutionId: row.snapshot.lease?.executionId ?? null,
    activeExecutionIds: row.snapshot.executions
      .filter(({ state }) => state === "active")
      .map(({ executionId }) => executionId)
      .sort(),
    blockingAssessment: row.blockingAssessment,
    workspace: row.workspace,
  };
}

/**
 * 「租约已交回」的 active/blocked 行:结算在发布终态前释放执行租约,所以没有 lease 就是「那个
 * runtime 已经说话并退场」。评审打回、长时停滞、等裁决都是这一形状,各自再按自己的证据收窄;还在
 * 跑的行(lease 仍被持有)一律不在此列。
 */
function leaseReturnedRows(rows: readonly AgendaSourceRow[]): readonly AgendaSourceRow[] {
  return rows.filter((row) => !leaseIsEffective(row.snapshot.lease));
}

/**
 * The kernel lifecycle receipt determines whether an active execution still has pending work.
 * Per row this reads only that task's execution dispatch index, never the
 * repository-wide dispatch table.
 */
function hasLiveWorker(projection: TaskProjectionQueries, row: AgendaSourceRow): boolean {
  return dispatchLifecycleHasPendingWork(
    row.snapshot.executions
      .filter(({ state }) => state === "active")
      .flatMap(({ executionId }) =>
        projection
          .readRuntimeDispatchesByTaskExecution(row.taskId, executionId)
          .map(({ event }) =>
            projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: [event.payload.dispatchId] }),
          ),
      ),
  );
}

/** The owner-action row for a lapsed-lease active execution, or null for every other shape. */
function restartRow(
  projection: TaskProjectionQueries,
  rootDir: string,
  status: "ready" | "pending",
  row: AgendaSourceRow,
  ports?: TaskCoreQueryPorts,
  pendingRestarts?: {
    readonly taskId: string;
    readonly snapshot: AgendaSourceRow["snapshot"];
    readonly context: import("@harness-anything/kernel").CompletionReadinessContext;
    readonly rootDir: string;
    readonly basis: import("./deferred-delivery-completion.ts").CompletionDeliveryBasis;
  }[],
): AgendaRestartRow | null {
  const execution = latestExecution(row.snapshot.executions.filter(({ state }) => state === "active"));
  if (releasedLeaseRestartNext(row.snapshot, execution) === null) return null;
  // The row must name the same step `ha task show` would. The hot path already proved the lapsed
  // lease and missing live worker; the complete judgment still owns earlier contract blockers
  // (projection lag, preset gap, missing closeout, ambiguous executions).
  const context = readCompletionContext(projection, row.taskId, row.snapshot, status, rootDir, undefined, ports);
  if (context.deferredDelivery && pendingRestarts) {
    const { deferredDelivery, reviewDispatchFailures: _failures, ...plainContext } = context;
    pendingRestarts.push({
      taskId: row.taskId,
      snapshot: row.snapshot,
      context: plainContext,
      rootDir: deferredDelivery.rootDir,
      basis: deferredDelivery.basis,
    });
  }
  const next = taskCompletionAction(row.snapshot, context);
  return next === null ? null : { ...agendaTaskRow(row), next: next.action };
}

/** 最新一轮 execution:按 iteration 取最大者的 state,不回看更早历史(同一轮内后到者胜出)。 */
function latestExecution(executions: readonly ProjectedExecution[]): ProjectedExecution | undefined {
  let latest: ProjectedExecution | undefined;
  for (const execution of executions)
    if (latest === undefined || execution.iteration >= latest.iteration) latest = execution;
  return latest;
}

/** A stopped worker with no accepted submission is actionable even though the task remains active. */
function unsubmittedDeliveryAttentionRows(
  projection: TaskProjectionQueries,
  rows: readonly AgendaSourceRow[],
): readonly {
  readonly taskId: string;
  readonly title: string;
  readonly since: string;
  readonly source: AgendaSourceRow;
}[] {
  return rows.flatMap((row) => {
    if (leaseIsEffective(row.snapshot.lease)) return [];
    const execution = latestExecution(row.snapshot.executions);
    if (!execution || execution.submission !== null) return [];
    const dispatches = [...projection.readRuntimeDispatchesByTaskExecution(row.taskId, execution.executionId)].sort(
        (left, right) => left.event.occurredAt.localeCompare(right.event.occurredAt),
      ),
      latest = dispatches.at(-1);
    if (
      !latest ||
      dispatchLifecycleSummary(
        projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: [latest.event.payload.dispatchId] }),
      ).outcome !== "stopped" ||
      latest.event.payload.role === "reviewer" ||
      latest.event.payload.squadId !== undefined ||
      dispatchLifecycleSummary(
        projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: [latest.event.payload.dispatchId] }),
      ).nextDispatchId !== null
    )
      return [];
    const outcome = projection
      .readRuntimeSessionEventsByType(latest.event.payload.runtimeSessionId, ["runtime_session_outcome_observed"])
      .findLast(
        (event) => event.schema === "agent-runtime-event/v1" && event.type === "runtime_session_outcome_observed",
      );
    if (
      !outcome ||
      outcome.type !== "runtime_session_outcome_observed" ||
      outcome.payload.outcome !== "stopped" ||
      outcome.payload.attempt?.classification !== "worker_stop"
    )
      return [];
    return [
      {
        taskId: row.taskId,
        title: row.snapshot.task?.title ?? row.taskId,
        since: outcome.payload.endedAt ?? latest.event.occurredAt,
        source: row,
      },
    ];
  });
}
/** Submitted execution rows that do not yet have an approved review for the current content cut. */
function awaitingExecutionRows(rows: readonly AgendaSourceRow[], includeApproved = false): AgendaExecutionRow[] {
  return rows.flatMap((row) =>
    row.snapshot.executions
      .filter(
        (execution) =>
          execution.state === "submitted" &&
          (includeApproved ||
            !hasApprovedReviewForExecution(row.snapshot.reviews, execution, row.snapshot.reviewDispositions ?? [])),
      )
      .map((execution) => ({
        taskId: row.taskId,
        title: row.snapshot.task?.title ?? row.taskId,
        work: row.work,
        pinned: row.snapshot.task!.pinned,
        executionId: execution.executionId,
        submittedAt: execution.submittedAt ?? row.updatedAt,
        blockingAssessment: row.blockingAssessment,
      })),
  );
}
function compareAgendaTasks(left: AgendaTaskRow, right: AgendaTaskRow): number {
  return Number(right.pinned) - Number(left.pinned) || left.taskId.localeCompare(right.taskId);
}
function compareAwaitingExecutions(left: AgendaExecutionRow, right: AgendaExecutionRow): number {
  return Number(right.pinned) - Number(left.pinned) || left.executionId.localeCompare(right.executionId);
}
