import { execFile } from "node:child_process";
import {
  approvedReviewHistoryForExecution,
  completionBlockers,
  hasEffectiveReviewForExecution,
  reviewReverifyRoute,
  taskCompletionNext,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import { changesRequestedReview } from "@harness-anything/kernel/internal/domain/completion-readiness.ts";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { frozenDeliveryComparisonBase } from "@harness-anything/application/internal/queries/task-completion-read.ts";
import {
  fetchHostingTargetBranch,
  mergeTaskHostingPr,
  readTaskHostingPrStatus,
  rerunTaskHostingPrFailedChecks,
  updateTaskHostingPrBranch,
  type HostingPrAdapterContext,
  type HostingPrStatus,
} from "./hosting-pr-adapter.ts";
import { detectHostingProvider } from "./hosting-provider.ts";
import { evaluateRepoCellAction, withAuthorizationDecision } from "./repo-cell-authorization.ts";
import type {
  RepoCellApiContext,
  RepoCellBinding,
  RepoCellOperationalContext,
  RepoTaskAction,
} from "./repo-cell-types.ts";
import { resolvePublicationGitEnvironment } from "./runtime-github-credentials.ts";
import { readCompletionContext } from "./task-completion-read.ts";
import { rebaseEquivalentDelivery } from "./task-delivery-containment.ts";
import { candidateSample, resolveUniquePrefix } from "./unique-id-prefix.ts";
import { writePortExternalObservation } from "./write-port-external-observation.ts";

const FORBIDDEN_LAND_MERGE_ARGS = [
  "mergeMethod",
  "merge_method",
  "mergeStrategy",
  "merge_strategy",
  "squash",
  "rebase",
  "force",
] as const;

type QueuedPublication = (action: RepoTaskAction, binding: RepoCellBinding) => WriteReceipt | Promise<WriteReceipt>;

function adapterContextForCell(cell: RepoCellOperationalContext): HostingPrAdapterContext {
  return {
    rootDir: cell.rootDir,
    repoId: cell.input.repoId,
    ...(cell.input.runtimeInstances ? { runtimeInstances: cell.input.runtimeInstances } : {}),
    ...(cell.input.prepareDaemonGitEnvironment
      ? { prepareDaemonGitEnvironment: cell.input.prepareDaemonGitEnvironment }
      : {}),
  };
}

function resolveTaskIdForPrAction(
  projection: RepoCellApiContext["projection"],
  requested: string,
  cellCodedError: RepoCellApiContext["cellCodedError"],
): string {
  const direct = projection.read(requested);
  if (direct.snapshot.task) return requested;
  const prefixed = resolveUniquePrefix(
    requested,
    projection.readTaskIndex().rows.map(({ taskId }) => taskId),
  );
  if (prefixed.matched) return prefixed.id;
  if (prefixed.candidates.length > 1) {
    throw cellCodedError(
      "task_ambiguous_id",
      `Task id ${requested} is a prefix of ${String(prefixed.candidates.length)} task ids ` +
        `(${candidateSample(prefixed.candidates)}). Use a longer prefix or the full id.`,
    );
  }
  throw cellCodedError("entity_not_found", `Task ${requested} does not exist.`);
}

function execGitCommand(
  rootDir: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", rootDir, ...args],
      {
        env,
        timeout: daemonRuntimePolicy.defaultValue.runtime.workerPushTimeoutMs,
        windowsHide: true,
      },
      (error, stdout) => {
        resolve({ ok: error === null, stdout: String(stdout ?? "").trim() });
      },
    );
  });
}

async function verifyPrHeadMatchesFrozenCut(input: {
  readonly context: HostingPrAdapterContext;
  readonly taskId: string;
  readonly pr: HostingPrStatus;
  readonly frozenSha: string | null;
  readonly comparisonBase: string | undefined;
  readonly cellCodedError: RepoCellApiContext["cellCodedError"];
}): Promise<{
  readonly rebaseEquivalent?: { readonly frozen: string; readonly head: string; readonly base: string };
}> {
  const { frozenSha, pr } = input;
  if (!frozenSha || pr.headSha === frozenSha) return {};
  const hosting = await detectHostingProvider(input.context.rootDir, undefined, true);
  const pubEnv = hosting
    ? await resolvePublicationGitEnvironment({
        provider: hosting.kind,
        repoId: input.context.repoId,
        instances: input.context.runtimeInstances?.(),
        prepareInstanceEnvironment: input.context.prepareDaemonGitEnvironment,
      })
    : null;
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, ...(pubEnv ?? {}), GIT_TERMINAL_PROMPT: "0" };
  writePortExternalObservation.noteRemoteChildProcess();
  const fetched = await execGitCommand(
    input.context.rootDir,
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "origin",
      `+refs/heads/${pr.baseBranch}:refs/remotes/origin/${pr.baseBranch}`,
      `+refs/heads/${pr.headBranch}:refs/remotes/origin/${pr.headBranch}`,
    ],
    gitEnv,
  );
  if (fetched.ok) {
    const remoteBaseRef = `refs/remotes/origin/${pr.baseBranch}`;
    const ancestor = await execGitCommand(
      input.context.rootDir,
      ["merge-base", "--is-ancestor", frozenSha, pr.headSha],
      gitEnv,
    );
    if (ancestor.ok) {
      const nonMergeExtras = await execGitCommand(
        input.context.rootDir,
        ["log", "--no-merges", "--format=%H", `${frozenSha}..${pr.headSha}`, "--not", remoteBaseRef],
        gitEnv,
      );
      if (nonMergeExtras.ok && nonMergeExtras.stdout.length === 0) return {};
    }
    const rebasedBase = await execGitCommand(
      input.context.rootDir,
      ["merge-base", "--all", remoteBaseRef, pr.headSha],
      gitEnv,
    );
    if (
      rebasedBase.ok &&
      rebasedBase.stdout &&
      rebaseEquivalentDelivery(
        input.context.rootDir,
        input.comparisonBase ?? "",
        frozenSha,
        rebasedBase.stdout,
        pr.headSha,
      )
    ) {
      return { rebaseEquivalent: { frozen: frozenSha, head: pr.headSha, base: rebasedBase.stdout } };
    }
  }
  throw input.cellCodedError(
    "pr_head_mismatch",
    `PR #${pr.number} head ${pr.headSha} does not match frozen submission ${frozenSha}; amend submission or update branch cleanly before landing.`,
  );
}

/** Read-only query of a task's PR state, mergeability, and CI check summary. */
export async function readTaskPrStatusAction(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
): Promise<WriteReceipt> {
  const requestedTaskId = cell.requiredCellText(action.taskId, "taskId");
  const taskId = resolveTaskIdForPrAction(cell.projection, requestedTaskId, cell.cellCodedError);
  const revision = cell.projection.read(taskId).snapshot.revision;
  const prStatus = await readTaskHostingPrStatus(adapterContextForCell(cell), taskId);
  return cell.readResult(cell.operationId(action, binding, cell.input.repoId, revision), prStatus, revision, null);
}

/**
 * Prepares `task-pr-rerun-failed`, `task-pr-update-branch`, or `task-land` outside the serial
 * RepoCell write queue while deferring all remote mutations until `enqueuePublication` has
 * passed `authorizeAtCurrentCut()`.
 */
export function prepareTaskPrOperation(
  context: RepoCellApiContext,
  action: RepoTaskAction,
): Promise<QueuedPublication> | null {
  if (
    action.kind !== "task-pr-rerun-failed" &&
    action.kind !== "task-pr-update-branch" &&
    action.kind !== "task-land"
  ) {
    return null;
  }
  const cell = context.extracted;
  const adapterContext = adapterContextForCell(cell);
  const requestedTaskId = typeof action.taskId === "string" ? action.taskId : "";

  return Promise.resolve().then(() => {
    if (!requestedTaskId.trim()) {
      throw cell.cellCodedError("invalid_command", `${action.kind} requires a taskId.`);
    }
    const taskId = resolveTaskIdForPrAction(cell.projection, requestedTaskId, cell.cellCodedError);

    if (action.kind === "task-pr-rerun-failed") {
      return async (_nextAction: RepoTaskAction, executionBinding: RepoCellBinding): Promise<WriteReceipt> => {
        const result = await rerunTaskHostingPrFailedChecks(adapterContext, taskId);
        const revision = cell.store.readHead()?.revision ?? 0;
        const opId = cell.operationId(action, executionBinding, cell.input.repoId, revision);
        const summary =
          result.rerunCount === 0
            ? `No failed CI checks to rerun on PR #${result.pr.number} (${result.pr.url}).`
            : `Reran ${result.rerunCount} failed CI job(s) on PR #${result.pr.number} (${result.rerunNames.join(", ")}): ${result.pr.url}.`;
        return {
          outcome: result.rerunCount === 0 ? "no_changes" : "applied",
          opId,
          revision,
          evidence: JSON.stringify(result),
          summary,
        } as WriteReceipt;
      };
    }

    if (action.kind === "task-pr-update-branch") {
      return async (_nextAction: RepoTaskAction, executionBinding: RepoCellBinding): Promise<WriteReceipt> => {
        const result = await updateTaskHostingPrBranch(adapterContext, taskId);
        const revision = cell.store.readHead()?.revision ?? 0;
        const opId = cell.operationId(action, executionBinding, cell.input.repoId, revision);
        return {
          outcome: "applied",
          opId,
          revision,
          evidence: JSON.stringify(result),
          summary: result.message,
        } as WriteReceipt;
      };
    }

    // task-land: enforce all 4 non-bypassable guardrails inside the authorized execution turn.
    return async (nextAction: RepoTaskAction, executionBinding: RepoCellBinding): Promise<WriteReceipt> => {
      for (const forbiddenField of FORBIDDEN_LAND_MERGE_ARGS) {
        if (Object.hasOwn(nextAction, forbiddenField) && nextAction[forbiddenField] !== undefined) {
          throw cell.cellCodedError(
            "pr_merge_method_forbidden",
            `Argument ${forbiddenField} is forbidden on task-land; merge strategy is locked to merge-commit (dec_mras7lmq).`,
          );
        }
      }

      const initial = await cell.service.read(taskId);
      const snapshot = initial.snapshot;
      if (!snapshot.task || snapshot.task.status !== "in_review" || snapshot.task.currentNode !== "review") {
        throw cell.cellCodedError(
          "task_not_in_review",
          `Task ${taskId} must be in_review at the review node before landing (current status=${snapshot.task?.status ?? "missing"}).`,
        );
      }

      const initialCompletion = readCompletionContext(
        cell.projection,
        taskId,
        snapshot,
        initial.status,
        cell.rootDir,
        executionBinding.actor,
      );
      const decision = taskCompletionNext(
        snapshot,
        {
          ...initialCompletion,
          authorization: executionBinding.authorizationDecision?.outcome === "allowed" ? "allowed" : "denied",
        },
        typeof nextAction.executionId === "string" ? nextAction.executionId : undefined,
      );
      const executionId = decision.executionId ?? "";
      const execution = executionId
        ? snapshot.executions.find(
            (candidate) =>
              candidate.executionId === executionId &&
              candidate.iteration === snapshot.task!.iteration &&
              candidate.state === "submitted" &&
              candidate.submission !== null,
          )
        : undefined;
      if (!executionId || !execution?.submission) {
        throw cell.cellCodedError(
          decision.blocker?.code ?? "not_in_review",
          decision.blocker?.next.reason ?? `Task ${taskId} has no single submitted execution cut ready to land.`,
        );
      }

      // Guardrail 1: independent review must explicitly be approved (never bypassed by low-risk overrides).
      const approvedReviews = approvedReviewHistoryForExecution(snapshot.reviews, execution);
      const rejectedReview = changesRequestedReview(snapshot.reviews, execution, snapshot.reviewDispositions ?? []);
      const effectiveReview = hasEffectiveReviewForExecution(snapshot.reviews, execution, snapshot.reviewDispositions);
      if (
        rejectedReview !== undefined ||
        !effectiveReview ||
        approvedReviews.length === 0 ||
        (initialCompletion.activeReviewDispatchIds?.length ?? 0) > 0
      ) {
        throw cell.cellCodedError(
          "review_not_approved",
          `Task ${taskId} execution ${executionId} requires an approved independent review with no active/rejected review pending.`,
        );
      }

      // Verify no non-consent, non-delivery completion blockers remain before touching the hosting PR.
      const blockers = completionBlockers(snapshot, executionId, initialCompletion);
      const preMergeBlocker = blockers.find(
        (blocker) => blocker.code !== "consent_missing" && blocker.code !== "delivery_missing",
      );
      if (preMergeBlocker) {
        throw cell.cellCodedError(preMergeBlocker.code, preMergeBlocker.next.reason);
      }

      // Check task-review-consent authorization before merging the PR on GitHub/GitLab.
      const consentAction = { kind: "task-review-consent", taskId };
      const consentAuthorization = await evaluateRepoCellAction({
        action: consentAction,
        binding: executionBinding,
        actionId: cell.operationId(consentAction, executionBinding, cell.input.repoId, snapshot.revision),
        repoId: cell.input.repoId,
        revision: snapshot.revision,
        now: cell.now(),
        readTask: (id) => cell.projection.read(id).snapshot.task,
      });
      if (consentAuthorization.outcome === "denied") {
        const denied = cell.rejected(
          cell.operationId(nextAction, executionBinding, cell.input.repoId, snapshot.revision),
          consentAuthorization.reasonCodes[0] ?? "authorization_denied",
        );
        return withAuthorizationDecision(denied, consentAuthorization);
      }

      // Guardrails 2 & 3: verify PR state/checks/head and merge strictly with merge-commit.
      const prStatus = await readTaskHostingPrStatus(adapterContext, taskId);
      const headVerification = await verifyPrHeadMatchesFrozenCut({
        context: adapterContext,
        taskId,
        pr: prStatus,
        frozenSha: execution.submission.commitSha ?? null,
        comparisonBase: frozenDeliveryComparisonBase(execution),
        cellCodedError: cell.cellCodedError,
      });

      const merged = await mergeTaskHostingPr(adapterContext, taskId, {
        expectedHeadSha: prStatus.headSha,
      });

      // Guardrail 4: fetch target base branch, annotate merge_commit_sha, and execute task-complete --consent.
      await fetchHostingTargetBranch(adapterContext, merged.pr.baseBranch);

      const landSteps: WriteReceipt[] = [];
      const existingAnnotations = execution.schema === "execution/v1" ? (execution.annotations ?? []) : [];
      if (headVerification.rebaseEquivalent) {
        const eq = headVerification.rebaseEquivalent;
        const eqNote = `rebase-equivalent:${eq.frozen}->${eq.head}:base=${eq.base}`;
        if (!existingAnnotations.some((entry) => entry.note === eqNote)) {
          landSteps.push(
            cell.annotateExecution(
              {
                kind: "task-annotate",
                taskId,
                executionId,
                annotationKind: "correction",
                note: eqNote,
              },
              executionBinding,
            ),
          );
        }
      }

      const mergeNote = `merge_commit_sha:${merged.mergeCommitSha}`;
      if (!existingAnnotations.some((entry) => entry.note === mergeNote)) {
        landSteps.push(
          cell.annotateExecution(
            {
              kind: "task-annotate",
              taskId,
              executionId,
              annotationKind: "correction",
              note: mergeNote,
            },
            executionBinding,
          ),
        );
      }

      const route = reviewReverifyRoute({
        reviews: snapshot.reviews,
        reviewResponses: snapshot.reviewResponses,
        execution,
      });
      const ownerVerifyRationale =
        route.kind === "owner-verify" && typeof nextAction.rationale === "string" && nextAction.rationale.trim()
          ? nextAction.rationale.trim()
          : undefined;
      const consentBinding: RepoCellBinding = {
        ...executionBinding,
        taskConsentAuthorizationDecision: consentAuthorization,
      };
      const completed = await cell.completeTask(
        {
          kind: "task-complete",
          taskId,
          executionId,
          consent: true,
          ...(ownerVerifyRationale !== undefined ? { rationale: ownerVerifyRationale } : {}),
        },
        consentBinding,
      );
      const combinedSteps = [
        ...landSteps,
        ...((completed as WriteReceipt & { readonly steps?: readonly WriteReceipt[] }).steps ?? []),
      ];
      if (completed.outcome !== "applied") {
        return {
          ...completed,
          steps: combinedSteps,
        } as WriteReceipt;
      }
      const summary = `Landed PR #${merged.pr.number} (${merged.mergeCommitSha}) via merge-commit and completed task ${taskId}.`;
      return {
        ...completed,
        steps: combinedSteps,
        summary,
      } as WriteReceipt;
    };
  });
}
