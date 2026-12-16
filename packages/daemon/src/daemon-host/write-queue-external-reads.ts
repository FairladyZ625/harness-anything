import { existsSync } from "node:fs";
import path from "node:path";
import { prepareTaskSubmission } from "./submission-preparation.ts";
import {
  currentSubmittedExecutions,
  type TaskProjectionQueries,
  type WriteReceiptDraft,
} from "@harness-anything/kernel";
import { artifactImportSourceResolution, prepareArtifactEntityImportSource } from "./artifact-entity-action.ts";
import type { RepoCellApiContext } from "./repo-cell-types.ts";
import { inWorktreeTurn, taskWorktreeInput } from "./task-worktree.ts";
import { startExecutionId } from "./repo-cell-command.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import { resolveStackedTaskBaseline } from "./stacked-task-start.ts";
import { prepareTaskStartWorktree, presetSnapshotReader, taskWorktreeBinding } from "./task-worktree.ts";
import { readPublishedTaskCut, workerPushFailureCode } from "./runtime-worker-push.ts";
import { requireCurrentExecutionScope } from "./runtime-execution-scope.ts";
import { publishTaskPullRequest, publishTaskWorkerBranch } from "./runtime-task-publication.ts";
import { taskPrBodyRenderer } from "./task-pr-body-render.ts";
import { detectHostingProvider } from "./hosting-provider.ts";
import { resolvePublicationGitEnvironment, type PublicationCredentialInstance } from "./runtime-github-credentials.ts";
import { runtimeErrorCode } from "../runtime-engine/runtime-spawn-errors.ts";
import { scrubProviderValue } from "./dispatch-stream.ts";
import { prepareTaskPrOperation } from "./task-pr-actions.ts";

type QueuedPublication = ((
  action: RepoTaskAction,
  binding: RepoCellBinding,
) => WriteReceiptDraft | Promise<WriteReceiptDraft>) & {
  /**
   * Appends what was read as its own durable writes before the action executes, so the action's
   * receipt never claims them: a rejected action stays rejected even though its reads were recorded.
   */
  readonly ingest?: (binding: RepoCellBinding) => void;
};

export function readsAuthoredWorktree(
  action: RepoTaskAction,
  source: RepoCellBinding["source"],
  projection: RepoCellApiContext["projection"],
  authoredTreeUnmaterialized = false,
): boolean {
  switch (action.kind) {
    case "doc-materialize":
    case "doc-retire":
    case "doc-conflict-resolve":
    case "doc-conflict-overwrite-center":
    case "decision-rematerialize":
    case "fact-rematerialize":
    case "task-rematerialize":
      return true;
    case "decision-dispatch-review":
      return !authoredTreeUnmaterialized;
    case "task-review-execution":
      return !authoredTreeUnmaterialized && !(Array.isArray(action.docChanges) && action.docChanges.length > 0);
    case "task-review-consent":
      return !authoredTreeUnmaterialized;
    case "doc-submit":
      return source === "local";
    case "task-artifact-add":
      return typeof action.source === "string";
    case "task-amend": {
      if (
        action.dryRun === true ||
        typeof action.taskId !== "string" ||
        !Array.isArray(action.patches) ||
        !action.patches.some(
          (patch) => patch !== null && typeof patch === "object" && "field" in patch && patch.field === "title",
        )
      )
        return false;
      const { packagePath } = projection.read(action.taskId);
      if (packagePath === null) return false;
      const plan = `${packagePath}/task_plan.md`;
      return Boolean(projection.readDocumentMetadata(plan).document ?? projection.readDocumentHistory?.(plan).document);
    }
    default:
      return false;
  }
}

// A URL artifact source, GitHub, or a task worktree's setup install can stall without bound, and every
// other write to the repository would wait behind it in the write queue. These finish first; only the
// returned publication of what they produced runs inside the queue.
export function readBeforeWriteQueue(
  context: RepoCellApiContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  beforeReadWrite?: Parameters<typeof prepareTaskSubmission>[3],
): Promise<QueuedPublication> | null {
  if (
    action.kind === "task-submit" ||
    action.kind === "task-settle" ||
    (action.kind === "task-complete" &&
      typeof action.taskId === "string" &&
      currentSubmittedExecutions(context.projection.read(action.taskId).snapshot).length === 0)
  )
    return prepareTaskSubmission(context, action, binding, beforeReadWrite!);
  const baseline =
    action.kind === "task-start" && typeof action.taskId === "string"
      ? resolveStackedTaskBaseline(
          context.projection,
          action.taskId,
          typeof action.stackOn === "string" ? action.stackOn : undefined,
        )
      : undefined;
  // The marker must name the execution the start will commit. An implicit id is deterministic from
  // this action/binding/cut, so bind it here and carry the same explicit id into the write.
  const startAction =
    action.kind === "task-start" && typeof action.taskId === "string"
      ? (() => {
          const snapshot = context.projection.read(action.taskId as string).snapshot;
          return {
            ...action,
            executionId: startExecutionId(action, binding, context.input.repoId, snapshot.revision, snapshot),
          };
        })()
      : action;
  const started = prepareTaskStartWorktree(
    taskWorktreeInput(context),
    startAction,
    binding.source,
    baseline?.kind === "commit" ? baseline.commitSha : undefined,
  );
  if (started)
    return started.then(
      (annotate) => async (action, binding) => annotate(await context.executeAction(startAction, binding)),
    );
  if (action.kind === "entity-import" && action.mode === "snapshot")
    return prepareArtifactEntityImportSource({
      rootDir: context.rootDir,
      repositoryId: context.input.repoId,
      action,
      projection: context.projection,
    }).then(
      (sourceResolution) => (action, binding) =>
        context.executeAction({ ...action, [artifactImportSourceResolution]: sourceResolution }, binding),
    );
  if (action.kind === "task-push") {
    // Everything, including the preflight, runs inside the async body: the caller turns a rejection
    // into an `op_rejected` receipt (`failAction`), while a synchronous throw would escape `run` as a
    // raw transport error — the operator would get no receipt, no code and no next action.
    return prepareTaskPushExecution(
      {
        rootDir: context.rootDir,
        repoId: context.input.repoId,
        now: () => context.now(),
        withProjection: (read) => read(context.projection),
        readRevision: () => context.store.readHead()?.revision ?? 0,
        runtimeInstances: context.input.runtimeInstances,
        prepareDaemonGitEnvironment: context.input.prepareDaemonGitEnvironment,
        cellCodedError: context.cellCodedError,
        withHumanSummary: context.withHumanSummary,
      },
      action,
      binding,
    );
  }
  const prOperation = prepareTaskPrOperation(context, action);
  if (prOperation) return prOperation;
  return null;
}

export interface TaskPushExecutionPort {
  readonly rootDir: string;
  readonly repoId: string;
  readonly now: () => string;
  readonly withProjection: <T>(read: (projection: TaskProjectionQueries) => T) => T;
  readonly readRevision: () => number;
  readonly runtimeInstances?: () => readonly PublicationCredentialInstance[];
  readonly prepareDaemonGitEnvironment?: (
    instanceId: string,
    provider: "github" | "gitlab",
    repoId: string,
  ) => Promise<NodeJS.ProcessEnv | null>;
  readonly cellCodedError: (code: string, message: string) => Error;
  readonly withHumanSummary?: (receipt: WriteReceiptDraft) => WriteReceiptDraft;
}

export async function prepareTaskPushExecution(
  port: TaskPushExecutionPort,
  action: RepoTaskAction,
  binding: RepoCellBinding,
): Promise<QueuedPublication> {
  const taskId = typeof action.taskId === "string" ? action.taskId : null;
  if (taskId === null) throw port.cellCodedError("invalid_command", "Task branch push requires a task id.");
  const { worktree, instanceId } = port.withProjection((projection) => {
    const snapshot = projection.read(taskId).snapshot,
      resolvedWorktree = taskWorktreeBinding(snapshot.task, presetSnapshotReader(projection));
    if (!resolvedWorktree)
      throw port.cellCodedError(
        "delivery_publish_failed",
        `Task ${taskId} has no Harness-managed repository worktree branch to publish.`,
      );
    if (binding.executionPrincipal)
      requireCurrentExecutionScope({
        action,
        binding,
        projection,
        now: port.now(),
      });
    const resolvedInstanceId = binding.executionPrincipal
      ? projection.readRuntimeDispatch(binding.executionPrincipal.runtimeSessionId)?.payload.instanceId
      : undefined;
    return { worktree: resolvedWorktree, instanceId: resolvedInstanceId };
  });
  const cwd = path.join(port.rootDir, worktree.path),
    hosting = await detectHostingProvider(port.rootDir, undefined, true),
    daemonGitEnvironment = hosting
      ? await resolvePublicationGitEnvironment({
          provider: hosting.kind,
          repoId: port.repoId,
          ...(typeof instanceId === "string" ? { instanceId } : {}),
          instances: port.runtimeInstances?.(),
          prepareInstanceEnvironment: port.prepareDaemonGitEnvironment,
        })
      : undefined;
  const gitEnvironment = daemonGitEnvironment
    ? {
        ...daemonGitEnvironment,
        GIT_ASKPASS: path.join(port.rootDir, "tools", "git-hooks", "git-askpass"),
        HARNESS_TASK_BOUND: "1",
      }
    : undefined;
  const projectionProxy = new Proxy({} as TaskProjectionQueries, {
    get:
      (_target, property) =>
      (...args: unknown[]) =>
        port.withProjection((projection) => {
          const fn = Reflect.get(projection, property) as (...callArgs: unknown[]) => unknown;
          return fn.apply(projection, args);
        }),
  });
  return async (_action: RepoTaskAction, executionBinding: RepoCellBinding) => {
    const latest = port.withProjection((projection) => projection.read(taskId).snapshot),
      executionId = binding.executionPrincipal?.executionId,
      executions = executionId
        ? latest.executions.filter((execution) => execution.executionId === executionId)
        : currentSubmittedExecutions(latest);
    if (executions.length > 1)
      throw port.cellCodedError(
        "ambiguous_execution",
        "Publish from the worker bound to the intended submitted execution.",
      );
    const submission = executions[0]?.submission,
      renderBody = submission
        ? await taskPrBodyRenderer({
            rootDir: port.rootDir,
            projection: projectionProxy,
            taskId,
            submission,
          })
        : undefined,
      pullRequest =
        hosting && submission?.commitSha
          ? {
              hosting,
              repoId: port.repoId,
              taskTitle: latest.task?.title ?? taskId,
              submission,
              ...(typeof action.body === "string" ? { body: action.body } : {}),
              ...(renderBody ? { renderBody } : {}),
            }
          : undefined,
      hasLocalWorktree = existsSync(cwd),
      publishedRemoteCommit =
        !hasLocalWorktree && submission?.commitSha
          ? await readPublishedTaskCut(port.rootDir, worktree.branch, gitEnvironment)
          : "";
    const publication =
        !hasLocalWorktree && submission?.commitSha && publishedRemoteCommit === submission.commitSha
          ? await (async () => {
              if (!pullRequest)
                return {
                  push: {
                    attempted: true as const,
                    ok: true as const,
                    branch: worktree.branch,
                    head: submission.commitSha,
                    pushedCommit: submission.commitSha,
                  },
                };
              try {
                const pr = await inWorktreeTurn(port.rootDir, () =>
                  publishTaskPullRequest(worktree.branch, pullRequest, gitEnvironment),
                );
                return {
                  push: {
                    attempted: true as const,
                    ok: true as const,
                    branch: worktree.branch,
                    head: submission.commitSha,
                    pushedCommit: submission.commitSha,
                  },
                  pullRequest: pr,
                };
              } catch (error) {
                const detail = String(scrubProviderValue(error instanceof Error ? error.message : String(error))).slice(
                    0,
                    512,
                  ),
                  code =
                    runtimeErrorCode(error) === "runtime_credential_unavailable"
                      ? "runtime_credential_unavailable"
                      : "delivery_publish_failed";
                const failure: Error & { code?: string } = new Error(
                  `Branch pushed; PR publication failed: ${detail} Retry: ha task push ${taskId}.`,
                  { cause: error },
                );
                failure.code = code;
                throw failure;
              }
            })()
          : await publishTaskWorkerBranch({
              cwd,
              canonicalRoot: port.rootDir,
              taskId,
              personId: executionBinding.actor.principal.personId,
              ...(submission?.commitSha ? { submittedCommitSha: submission.commitSha } : {}),
              ...(gitEnvironment ? { env: gitEnvironment } : {}),
              ...(pullRequest ? { pullRequest } : {}),
            }),
      pushed = publication.push;
    if (!pushed.attempted || !pushed.ok)
      throw port.cellCodedError(
        workerPushFailureCode(pushed),
        pushed.attempted ? pushed.detail : `Task branch push refused: ${pushed.reason}.`,
      );
    const evidence =
      `Worker branch pushed: ${pushed.branch} @ ${pushed.pushedCommit}.` +
      (publication.pullRequest
        ? ` Pull request: ${publication.pullRequest.url}.`
        : submission?.commitSha
          ? " Origin is not a supported PR host."
          : " Submit the delivery before publishing its pull request.");
    const draft = {
      outcome: "applied",
      opId: `task-push:${taskId}:${pushed.pushedCommit}`,
      revision: port.readRevision(),
      evidence,
      summary: evidence,
    } as WriteReceiptDraft;
    return port.withHumanSummary ? port.withHumanSummary(draft) : draft;
  };
}
