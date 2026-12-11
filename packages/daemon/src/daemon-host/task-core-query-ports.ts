import path from "node:path";
import { existsSync } from "node:fs";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { localGitObjectRefStore } from "@harness-anything/storage";
import type { TaskCoreQueryPorts } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import { taskLineageExecutorCandidates } from "./dispatch-read.ts";
import { readIncidentActionReceipt } from "./decision-incident-receipt.ts";
import { readReckoningAgenda } from "./reckoning-agenda-read.ts";
import { isolateDaemonTaskSnapshotRows } from "./protocol/daemon-protocol.contract.ts";
import {
  deliveryContainment,
  rebaseEquivalentDelivery,
  verifiedDeliveryMergeOnTarget,
} from "./task-delivery-containment.ts";
import {
  isInsideReadWorkerDeliveryGuard,
  recordReadWorkerDeferredDelivery,
  rejectSyncGitInsideReadWorker,
} from "./task-delivery-containment-async.ts";
import { isLinkedWorktree, readWorktreeSetupSucceeded } from "./worktree-setup.ts";
import { readDispatchRuling } from "../runtime-engine/runtime-ruling.ts";
import { runProcessText } from "./process-port.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";

const diffArgs = (baseline: string, commit: string) => [
  "diff",
  "--no-ext-diff",
  "--no-color",
  "--unified=3",
  baseline,
  commit,
  "--",
];
/** Live host probes. Cloud callers omit the port object instead of using this binding. */
export const daemonTaskCoreQueryPorts: TaskCoreQueryPorts = {
  linkedWorktree: isLinkedWorktree,
  taskPlanPresent: (rootDir, packagePath) =>
    existsSync(path.join(resolveHarnessLayout(rootDir).authoredRoot, packagePath, "task_plan.md")),
  readWorktreeSetupSucceeded,
  get deferDelivery() {
    return isInsideReadWorkerDeliveryGuard() ? recordReadWorkerDeferredDelivery : undefined;
  },
  git: {
    hasCommit: (rootDir, sha) => {
      rejectSyncGitInsideReadWorker();
      return localGitObjectRefStore.hasCommit(rootDir, sha);
    },
    isAncestor: (rootDir, ancestor, descendant) => {
      rejectSyncGitInsideReadWorker();
      return (
        localGitObjectRefStore.isAncestor(rootDir, ancestor, descendant) ||
        verifiedDeliveryMergeOnTarget(rootDir, ancestor, descendant)
      );
    },
    rebaseEquivalentDelivery: (rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead) => {
      rejectSyncGitInsideReadWorker();
      return rebaseEquivalentDelivery(rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead);
    },
    deliveryContainment: (rootDir, baseline, deliveryCommit, mergeCommit) => {
      rejectSyncGitInsideReadWorker();
      return deliveryContainment(rootDir, baseline, deliveryCommit, mergeCommit);
    },
  },
  gitDiff: (rootDir, baselineRef, commitSha) =>
    runProcessText(
      "git",
      diffArgs(baselineRef, commitSha),
      rootDir,
      undefined,
      storageReadPolicy.defaultValue.deadlines.query,
    ),
  readIncidentActionReceipt,
  readReckoningAgenda,
  readDispatchRuling,
  executorDeclarationCandidates: (projection, taskId, executionId) =>
    taskLineageExecutorCandidates({ projection, taskId, executionId }).exact.map((candidate) => candidate.executorId),
  isolateRows: isolateDaemonTaskSnapshotRows,
};
