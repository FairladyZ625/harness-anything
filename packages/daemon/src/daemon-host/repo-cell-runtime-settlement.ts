import {
  applyTransition,
  canonicalEventWritePlan,
  compileTaskLifecycleWrite,
  lifecycleDocumentFetchPaths,
  normalizeTaskLifecycleCommand,
  previewDispatchLifecycleOutcome,
  type AgentRuntimeEventV1,
  type CanonicalEventWriteBundle,
  type CompletionReadinessContext,
  type DispatchLifecycleView,
  isSamePerson,
  stableStringify,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { authorizeRuntimeRepoAction } from "./repo-cell-authorization.ts";
import {
  commitRuntimeSessionBundle,
  type RuntimeSessionBundle,
} from "@harness-anything/application/internal/commands/entity-action-runtime-session.ts";
import { publicationKillpoints } from "@harness-anything/application/internal/commands/entity-action-relation.ts";
import { readCompletionContext } from "./task-completion-read.ts";
import {
  createEmptyMutableGitFacts,
  resolveGitQuestionsAsync,
  tryWithGitReadFacts,
  type MutableSerializedGitFacts,
} from "./task-delivery-containment-async.ts";
import type { RepoCellActionContext } from "./repo-cell-types.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";

/** Pre-verified settlement authorization proofs and completion contexts prepared outside the exclusive write queue. */
export interface PreparedRuntimeSettlement {
  readonly opId: string;
  readonly runtimeSessionId: string;
  readonly taskId: string;
  readonly leaseExecutionId: string;
  readonly leaseVersion: number;
  readonly snapshotRevision: number;
  readonly taskStatus: string;
  readonly taskParentId: string | null;
  readonly taskClass: string | null;
  readonly actorKey: string;
  readonly sourceKey: string;
  readonly releaseReason: string;
  readonly releaseAuthorized: RepoCellBinding;
  readonly releaseCompletionContext: CompletionReadinessContext;
  readonly blockedReason: string | null;
  readonly blockedAuthorized: RepoCellBinding | null;
  readonly blockedCompletionContext: CompletionReadinessContext | null;
}

function serializedGitFactCount(facts: MutableSerializedGitFacts): number {
  return (
    Object.keys(facts.hasCommit).length +
    Object.keys(facts.isAncestor).length +
    Object.keys(facts.rebaseEquivalentDelivery).length +
    Object.keys(facts.deliveryContainment).length
  );
}

/** Resolve readCompletionContext without spawning synchronous git subprocesses on the worker thread. */
async function readCompletionContextAsync(
  projection: RepoCellActionContext["projection"],
  taskId: string,
  snapshot: Parameters<typeof readCompletionContext>[2],
  status: "ready" | "pending",
  rootDir: string,
): Promise<CompletionReadinessContext> {
  const facts = createEmptyMutableGitFacts();
  for (;;) {
    const attempt = tryWithGitReadFacts(facts, () =>
      readCompletionContext(projection, taskId, snapshot, status, rootDir),
    );
    if (attempt.ok) return attempt.value;
    const before = serializedGitFactCount(facts);
    await resolveGitQuestionsAsync(attempt.questions, facts);
    if (serializedGitFactCount(facts) === before) break;
  }
  return readCompletionContext(projection, taskId, snapshot, status, rootDir);
}

function findCompetingActiveLeaseGroup(
  cell: RepoCellActionContext,
  current: DispatchLifecycleView,
  task: NonNullable<DispatchLifecycleView["attempt"]["task"]>,
): DispatchLifecycleView | null {
  for (let cursor: string | undefined; ; ) {
    const page = cell.projection.readDispatchLifecycle({
      by: "active",
      limit: storageReadPolicy.defaultValue.listDefaults.dispatchLifecycleLimit,
      ...(cursor ? { cursor } : {}),
    });
    if (page.status !== "ready") throw cell.cellCodedError("projection_pending", "Active dispatches are not ready.");
    const competing = page.rows.find(
      (row) =>
        row.attemptGroupId !== current.attemptGroupId &&
        !row.policy.groupSettled &&
        !row.policy.canResolveRuling &&
        row.attempt.task?.taskId === task.taskId &&
        row.attempt.task.executionId === task.executionId &&
        row.attempt.task.leaseVersion === task.leaseVersion,
    );
    if (competing !== undefined) return competing;
    if (page.nextCursor === null) return null;
    cursor = page.nextCursor;
  }
}

/**
 * Prepare non-transactional settlement authorization and completion context OUTSIDE the exclusive write queue.
 * The exclusive commit turn re-verifies all preconditions, OCC revision/ancestry, and idempotency before applying
 * any prepared proof, so zero TOCTOU window or authorization weakening is introduced.
 */
export async function prepareRuntimeSettlement(
  cell: RepoCellActionContext,
  event: { readonly opId: string; readonly payload: Readonly<Record<string, unknown>> },
  binding: RepoCellBinding,
): Promise<PreparedRuntimeSettlement | null> {
  const runtimeSessionId = typeof event.payload.runtimeSessionId === "string" ? event.payload.runtimeSessionId : null;
  if (!runtimeSessionId) return null;
  const dispatch = cell.projection.readRuntimeDispatch(runtimeSessionId);
  if (!dispatch) return null;
  const group = cell.projection.readDispatchLifecycle({
    by: "group",
    attemptGroupId: dispatch.payload.attemptGroupId ?? dispatch.payload.dispatchId,
  });
  if (group.status !== "ready" || group.rows.length !== 1) return null;
  const current = group.rows[0]!;
  if (current.attempt.runtimeSessionId !== runtimeSessionId) return null;
  if (current.policy.attemptSettled && !current.policy.fallbackPending) return null;
  const headRevision = cell.store.readHead()?.revision ?? 0,
    occurredAt = cell.now(),
    previewEvent = {
      schema: "agent-runtime-event/v1" as const,
      eventId: `prepare-${event.opId}`,
      opId: event.opId,
      workspaceId: cell.input.repoId,
      workspaceRevision: headRevision + 1,
      occurredAt,
      actor: binding.actor,
      source: binding.source,
      type: "runtime_session_outcome_observed" as const,
      payload: {
        ...event.payload,
        dispatchId:
          typeof event.payload.dispatchId === "string" ? event.payload.dispatchId : dispatch.payload.dispatchId,
      } as Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_outcome_observed" }>["payload"],
    },
    preview = previewDispatchLifecycleOutcome(current, previewEvent);
  if (preview.kind !== "applied" || !preview.canSettle || preview.groupPhase === "waiting_backoff") return null;
  const task = current.attempt.task;
  if (!task || task.role !== "implementer") return null;
  const outcome = typeof event.payload.outcome === "string" ? event.payload.outcome : "";
  if (
    cell.shouldPreserveLeaseForThreadWaiting?.({
      taskId: task.taskId,
      dispatchId: current.attempt.dispatchId,
      outcome,
      hasRuling: preview.ruling !== null,
    })
  )
    return null;
  const read = cell.projection.read(task.taskId),
    lease = read.snapshot.lease;
  if (!cell.projectionReady(read) || !read.snapshot.task || !read.packagePath) return null;
  if (
    !lease ||
    (task.executionId === lease.executionId && task.leaseVersion !== null && lease.version !== task.leaseVersion) ||
    (task.executionId !== lease.executionId && lease.actor.executor?.id !== `runtime-session:${runtimeSessionId}`) ||
    !isSamePerson(lease.actor, binding.actor) ||
    stableStringify(lease.source) !== stableStringify(binding.source)
  )
    return null;
  if (findCompetingActiveLeaseGroup(cell, current, task) !== null) return null;

  const releaseReason = `Runtime session ${runtimeSessionId} reached a terminal dispatch state.`,
    needsBlockedTransition = preview.ruling !== null && read.snapshot.task.status === "active",
    attemptReason = previewEvent.payload.attempt?.reason,
    blockedReason = needsBlockedTransition
      ? `Worker is waiting for owner ruling: ${attemptReason ?? "runtime escalation"}`
      : null;

  const [releaseAuthorized, blockedAuthorized] = await Promise.all([
    authorizeRuntimeRepoAction({
      repoId: cell.input.repoId,
      action: { kind: "task-release", taskId: task.taskId, reason: releaseReason },
      binding,
      actionId: `runtime-settlement:${event.opId}:task-release`,
      revision: headRevision,
      now: cell.now(),
      projection: cell.projection,
    }),
    blockedReason !== null
      ? authorizeRuntimeRepoAction({
          repoId: cell.input.repoId,
          action: { kind: "task-transition", taskId: task.taskId, status: "blocked", reason: blockedReason },
          binding,
          actionId: `runtime-settlement:${event.opId}:task-transition`,
          revision: headRevision + 1,
          now: cell.now(),
          projection: cell.projection,
        })
      : Promise.resolve(null),
  ]);

  const releaseCommand = cell.withServerMeta(
      normalizeTaskLifecycleCommand(
        {
          workspaceId: cell.input.repoId,
          actor: releaseAuthorized.actor,
          source: releaseAuthorized.source,
          expectedRevision: read.snapshot.revision,
        },
        {
          type: "ReleaseRuntimeLease",
          taskId: task.taskId,
          executionId: lease.executionId,
          leaseVersion: lease.version,
          reason: releaseReason,
        },
      ),
      null,
      headRevision,
      cell.now(),
    ),
    releaseTransition = applyTransition(read.snapshot, releaseCommand, {}),
    releaseCompletionContext = await readCompletionContextAsync(
      cell.projection,
      task.taskId,
      releaseTransition.snapshot,
      read.status,
      cell.rootDir,
    );

  let blockedCompletionContext: CompletionReadinessContext | null = null;
  const activeTaskStatus = read.snapshot.task.status;
  if (
    blockedAuthorized !== null &&
    blockedReason !== null &&
    releaseTransition.snapshot.task?.status === activeTaskStatus
  ) {
    const blockedCommand = cell.withServerMeta(
        normalizeTaskLifecycleCommand(
          {
            workspaceId: cell.input.repoId,
            actor: blockedAuthorized.actor,
            source: blockedAuthorized.source,
            expectedRevision: releaseTransition.snapshot.revision,
          },
          {
            type: "TransitionTask",
            taskId: task.taskId,
            status: "blocked",
            reason: blockedReason,
            force: false,
          },
        ),
        null,
        releaseTransition.event.workspaceRevision,
        cell.now(),
      ),
      blockedTransition = applyTransition(releaseTransition.snapshot, blockedCommand, {});
    blockedCompletionContext = await readCompletionContextAsync(
      cell.projection,
      task.taskId,
      blockedTransition.snapshot,
      read.status,
      cell.rootDir,
    );
  }

  return {
    opId: event.opId,
    runtimeSessionId,
    taskId: task.taskId,
    leaseExecutionId: lease.executionId,
    leaseVersion: lease.version,
    snapshotRevision: read.snapshot.revision,
    taskStatus: read.snapshot.task.status,
    taskParentId: read.snapshot.task.metadata?.parentTaskId ?? null,
    taskClass: read.snapshot.task.taskClass ?? null,
    actorKey: stableStringify(binding.actor),
    sourceKey: stableStringify(binding.source),
    releaseReason,
    releaseAuthorized,
    releaseCompletionContext,
    blockedReason,
    blockedAuthorized,
    blockedCompletionContext,
  };
}

/** Accept the runtime outcome and its owned task settlement in the same center transaction. */
export async function commitRuntimeSettlement(
  cell: RepoCellActionContext,
  bundle: RuntimeSessionBundle,
  binding: RepoCellBinding,
) {
  const event = bundle.event;
  if (event.type !== "runtime_session_outcome_observed") throw new Error("runtime outcome required");
  const commit = (value: RuntimeSessionBundle) =>
    commitRuntimeSessionBundle(cell.store, cell.projection, value, binding.authorizationDecision!, () =>
      publicationKillpoints(cell.input.killpoint),
    );
  const dispatch = cell.projection.readRuntimeDispatch(event.payload.runtimeSessionId);
  if (!dispatch) return commit(bundle);
  const group = cell.projection.readDispatchLifecycle({
    by: "group",
    attemptGroupId: dispatch.payload.attemptGroupId ?? dispatch.payload.dispatchId,
  });
  if (group.status !== "ready" || group.rows.length !== 1)
    throw cell.cellCodedError("runtime_event_missing", "Dispatch lifecycle group is not ready for settlement.");
  const current = group.rows[0]!;
  if (current.attempt.runtimeSessionId !== event.payload.runtimeSessionId)
    throw cell.cellCodedError("runtime_terminal_superseded", "The dispatch attempt is no longer current.");
  const preview = previewDispatchLifecycleOutcome(current, event);
  if (preview.kind !== "applied")
    throw cell.cellCodedError("runtime_event_rejected", "Dispatch lifecycle rejected the terminal outcome.");
  if (current.policy.attemptSettled && !current.policy.fallbackPending) return commit(bundle);
  if (!preview.canSettle)
    throw cell.cellCodedError("runtime_process_group_unproven", "Dispatch settlement requires accepted stop proof.");
  const task = current.attempt.task;
  if (!task || task.role !== "implementer" || preview.groupPhase === "waiting_backoff") return commit(bundle);
  if (
    cell.shouldPreserveLeaseForThreadWaiting?.({
      taskId: task.taskId,
      dispatchId: current.attempt.dispatchId,
      outcome: event.payload.outcome,
      hasRuling: preview.ruling !== null,
    })
  )
    return commit(bundle);
  const read = cell.projection.read(task.taskId),
    lease = read.snapshot.lease;
  if (!cell.projectionReady(read) || !read.snapshot.task || !read.packagePath)
    throw cell.cellCodedError("projection_pending", "Task settlement projection is not ready.");
  if (
    !lease ||
    (task.executionId === lease.executionId && task.leaseVersion !== null && lease.version !== task.leaseVersion) ||
    (task.executionId !== lease.executionId &&
      lease.actor.executor?.id !== `runtime-session:${event.payload.runtimeSessionId}`) ||
    !isSamePerson(lease.actor, binding.actor) ||
    stableStringify(lease.source) !== stableStringify(binding.source)
  )
    return commit(bundle);
  if (findCompetingActiveLeaseGroup(cell, current, task) !== null) return commit(bundle);
  const prepared = binding.preparedRuntimeSettlement,
    preparedAuthMatches =
      prepared !== undefined &&
      prepared.opId === event.opId &&
      prepared.runtimeSessionId === event.payload.runtimeSessionId &&
      prepared.taskId === task.taskId &&
      prepared.actorKey === stableStringify(binding.actor) &&
      prepared.sourceKey === stableStringify(binding.source) &&
      prepared.taskParentId === (read.snapshot.task.metadata?.parentTaskId ?? null) &&
      prepared.taskClass === (read.snapshot.task.taskClass ?? null),
    preparedContextMatches =
      preparedAuthMatches &&
      prepared.leaseExecutionId === lease.executionId &&
      prepared.leaseVersion === lease.version &&
      prepared.snapshotRevision === read.snapshot.revision &&
      prepared.taskStatus === read.snapshot.task.status;
  const preceding: CanonicalEventWriteBundle[] = [],
    documents = new Map<string, { path: string; body: string; blobSha256: string }>();
  let snapshot = read.snapshot,
    revision = cell.store.readHead()?.revision ?? 0;
  const prepare = async (
    intent: Extract<
      Parameters<typeof normalizeTaskLifecycleCommand>[1],
      { type: "ReleaseRuntimeLease" | "TransitionTask" }
    >,
    action: RepoTaskAction,
    preAuthorized: RepoCellBinding | null,
    preCompletionContext: CompletionReadinessContext | null,
  ) => {
    const authorized =
        preAuthorized !== null && preAuthorized.authorizationDecision?.outcome === "allowed"
          ? preAuthorized
          : await authorizeRuntimeRepoAction({
              repoId: cell.input.repoId,
              action,
              binding,
              actionId: `runtime-settlement:${event.opId}:${action.kind}`,
              revision,
              now: cell.now(),
              projection: cell.projection,
            }),
      command = cell.withServerMeta(
        normalizeTaskLifecycleCommand(
          {
            workspaceId: cell.input.repoId,
            actor: authorized.actor,
            source: authorized.source,
            expectedRevision: snapshot.revision,
          },
          intent,
        ),
        null,
        revision,
        cell.now(),
      );
    const transition = applyTransition(snapshot, command, {});
    for (const path of lifecycleDocumentFetchPaths(transition.event, read.packagePath!)) {
      if (documents.has(path)) continue;
      const active = cell.projection.readDocument(path),
        document = active.document ? active : (cell.projection.readDocumentHistory?.(path) ?? active);
      if (!cell.projectionReady(document))
        throw cell.cellCodedError("content_not_ready", `Document ${path} is not ready.`);
      if (document.document) documents.set(path, document.document);
    }
    const compiled = compileTaskLifecycleWrite({
      event: transition.event,
      snapshot: transition.snapshot,
      packagePath: read.packagePath,
      currentDocuments: [...documents.values()],
      completionContext:
        preCompletionContext ??
        readCompletionContext(cell.projection, task.taskId, transition.snapshot, read.status, cell.rootDir),
    });
    for (const [index, claim] of (compiled.event.payload.documentClaims ?? []).entries())
      documents.set(claim.path, {
        path: claim.path,
        body: String(compiled.blobs[index]!.body),
        blobSha256: claim.sha256,
      });
    preceding.push(compiled);
    snapshot = transition.snapshot;
    revision = transition.event.workspaceRevision;
  };
  const reason = `Runtime session ${event.payload.runtimeSessionId} reached a terminal dispatch state.`;
  await prepare(
    {
      type: "ReleaseRuntimeLease",
      taskId: task.taskId,
      executionId: lease.executionId,
      leaseVersion: lease.version,
      reason,
    },
    { kind: "task-release", taskId: task.taskId, reason },
    preparedAuthMatches && prepared.releaseReason === reason ? prepared.releaseAuthorized : null,
    preparedContextMatches ? prepared.releaseCompletionContext : null,
  );
  if (preview.ruling !== null && snapshot.task?.status === "active") {
    const reason = `Worker is waiting for owner ruling: ${event.payload.attempt?.reason ?? "runtime escalation"}`;
    await prepare(
      { type: "TransitionTask", taskId: task.taskId, status: "blocked", reason, force: false },
      { kind: "task-transition", taskId: task.taskId, status: "blocked", reason },
      preparedAuthMatches && prepared.blockedReason === reason ? prepared.blockedAuthorized : null,
      preparedContextMatches && prepared.blockedReason === reason ? prepared.blockedCompletionContext : null,
    );
  }
  const outcome = {
    ...event,
    workspaceRevision: (preceding.at(-1)?.event.workspaceRevision ?? event.workspaceRevision) + 1,
  };
  return commit({
    ...bundle,
    event: outcome,
    plan: canonicalEventWritePlan(outcome, "agent-runtime/v1", outcome.opId),
    preceding,
  });
}
