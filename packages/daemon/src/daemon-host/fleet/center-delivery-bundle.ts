import path from "node:path";
import {
  currentExecutionCuts,
  deliveryTargetRef,
  INITIAL_SETTINGS_V1,
  isNativeExecution,
  type RepositorySettingsV1,
} from "@harness-anything/kernel";
import { unbundleGitBundleToRef } from "@harness-anything/storage";
import { runtimeErrorCode, runtimeErrorMessage } from "../../runtime-engine/runtime-spawn-errors.ts";
import { assertFleetDeliveryHolder, type FleetDeliveryTask } from "../fleet-task-delivery.ts";
import { fetchWorkerDelivery } from "../runtime-worker-push.ts";
import { deliveryContainment, EMPTY_TREE_SHA, rebaseEquivalentDelivery } from "../task-delivery-containment.ts";
import { discardOwnedClaims, type FleetLeaseClaimsContext } from "./center-lease-claims.ts";
import { FLEET_UPLOAD_MAX_BYTES, type FleetDescriptor, type FleetTaskAction } from "./command-protocol.ts";
import { FleetFault } from "./center-types.ts";

export const FLEET_DELIVERY_BUNDLE_MEDIA_TYPE = "application/vnd.harness.git-bundle";

function bundleClaimPath(
  context: Pick<FleetLeaseClaimsContext, "safeLocal">,
  repoId: string,
  descriptor: FleetDescriptor,
): string {
  return path.join(context.safeLocal(repoId, "doc-sync-claims"), path.basename(descriptor.ref));
}

function enforceDeliveryBundleDescriptor(
  context: FleetLeaseClaimsContext,
  nodeId: string,
  repoId: string,
  descriptor: FleetDescriptor,
  expectedGenerations: ReadonlyMap<string, number> | undefined,
  errorCode: string,
): void {
  if (descriptor.mediaType !== FLEET_DELIVERY_BUNDLE_MEDIA_TYPE) {
    discardOwnedClaims(context, nodeId, repoId, [{ candidate: descriptor }], expectedGenerations);
    throw new FleetFault(errorCode, `Unexpected delivery bundle mediaType ${descriptor.mediaType}.`);
  }
  if (descriptor.size <= 0 || descriptor.size > FLEET_UPLOAD_MAX_BYTES) {
    discardOwnedClaims(context, nodeId, repoId, [{ candidate: descriptor }], expectedGenerations);
    throw new FleetFault(
      errorCode,
      `Delivery bundle size ${descriptor.size} exceeds allowed limit ${FLEET_UPLOAD_MAX_BYTES}.`,
    );
  }
}

function submitBundleRef(taskId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(taskId))
    throw new FleetFault("invalid_field", `Task id ${taskId} cannot name a delivery ref.`);
  return `refs/harness/delivery/submit/${taskId}`;
}

function mergeBundleRef(mergeSha: string): string {
  return `refs/harness/delivery/merge/${mergeSha}`;
}

async function applySubmitDeliveryBundle(input: {
  readonly context: FleetLeaseClaimsContext;
  readonly rootDir: string;
  readonly nodeId: string;
  readonly repoId: string;
  readonly taskId: string;
  readonly snapshot: FleetDeliveryTask;
  readonly executionId: string;
  readonly requestedCommitSha: string | undefined;
  readonly descriptor: FleetDescriptor;
  readonly bundleGenerations: ReadonlyMap<string, number> | undefined;
}): Promise<string> {
  enforceDeliveryBundleDescriptor(
    input.context,
    input.nodeId,
    input.repoId,
    input.descriptor,
    input.bundleGenerations,
    "delivery_fetch_failed",
  );
  if (!input.requestedCommitSha || !/^[0-9a-f]{40}$/u.test(input.requestedCommitSha)) {
    discardOwnedClaims(
      input.context,
      input.nodeId,
      input.repoId,
      [{ candidate: input.descriptor }],
      input.bundleGenerations,
    );
    throw new FleetFault("delivery_fetch_failed", "Task submit with deliveryBundle requires a 40-character commitSha.");
  }
  const execution = input.snapshot.executions.find((entry) => entry.executionId === input.executionId);
  const baseline = execution && isNativeExecution(execution) ? execution.deliveryBaseline : undefined;
  const deliveryBaselineSha = baseline?.kind === "commit" ? baseline.commitSha : undefined;
  const bundlePath = bundleClaimPath(input.context, input.repoId, input.descriptor);
  try {
    return await unbundleGitBundleToRef({
      repoRoot: input.rootDir,
      bundlePath,
      expectedCommitSha: input.requestedCommitSha,
      targetRef: submitBundleRef(input.taskId),
      maxBytes: FLEET_UPLOAD_MAX_BYTES,
      ...(deliveryBaselineSha ? { deliveryBaselineSha } : {}),
    });
  } catch (error) {
    discardOwnedClaims(
      input.context,
      input.nodeId,
      input.repoId,
      [{ candidate: input.descriptor }],
      input.bundleGenerations,
    );
    throw new FleetFault(
      "delivery_fetch_failed",
      `Delivery git bundle rejected: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function applyCompleteDeliveryBundle(input: {
  readonly context: FleetLeaseClaimsContext;
  readonly rootDir: string;
  readonly nodeId: string;
  readonly repoId: string;
  readonly taskId: string;
  readonly snapshot: FleetDeliveryTask;
  readonly requestedExecutionId: string | undefined;
  readonly descriptor: FleetDescriptor;
  readonly bundleGenerations: ReadonlyMap<string, number> | undefined;
  readonly readDeliverySettings: () => Promise<RepositorySettingsV1["delivery"]>;
}): Promise<void> {
  const rejectFault = (message: string): FleetFault => {
    discardOwnedClaims(
      input.context,
      input.nodeId,
      input.repoId,
      [{ candidate: input.descriptor }],
      input.bundleGenerations,
    );
    return new FleetFault("delivery_missing", message);
  };
  enforceDeliveryBundleDescriptor(
    input.context,
    input.nodeId,
    input.repoId,
    input.descriptor,
    input.bundleGenerations,
    "delivery_missing",
  );
  const cuts = currentExecutionCuts(input.snapshot);
  const execution = input.requestedExecutionId
    ? cuts.find((entry) => entry.executionId === input.requestedExecutionId)
    : cuts.length === 1
      ? cuts[0]
      : undefined;
  if (!execution?.submission)
    throw rejectFault(`Task ${input.taskId} has no matching submitted execution for a merge delivery bundle.`);
  const mergeSha =
    execution!.schema === "execution/v1"
      ? execution!.annotations?.findLast((entry) => /^merge_commit_sha:[0-9a-f]{40}$/u.test(entry.note))?.note.slice(17)
      : undefined;
  if (!mergeSha)
    throw rejectFault(`Task ${input.taskId} execution ${execution!.executionId} has no merge_commit_sha annotation.`);
  const rebaseEquivalent =
    execution!.schema === "execution/v1"
      ? execution!.annotations
          ?.filter((entry) => entry.kind === "correction")
          .map((entry) => {
            const match = /^rebase-equivalent:([0-9a-f]{40})->([0-9a-f]{40}):base=([0-9a-f]{40})$/u.exec(entry.note);
            return match === null ? undefined : { frozen: match[1]!, head: match[2]!, base: match[3]! };
          })
          .findLast((value) => value !== undefined)
      : undefined;
  const submissionCommitSha = execution!.submission!.commitSha;
  if (!submissionCommitSha)
    throw rejectFault(`Task ${input.taskId} execution ${execution!.executionId} has no submitted commitSha.`);
  const deliverySettings = await input.readDeliverySettings().catch(() => INITIAL_SETTINGS_V1.delivery);
  const targetRef = deliveryTargetRef(deliverySettings);
  const baseline = execution!.deliveryBaseline;
  const baselineRef =
    baseline === undefined ? null : baseline.kind === "empty-tree" ? EMPTY_TREE_SHA : baseline.commitSha;
  const bundlePath = bundleClaimPath(input.context, input.repoId, input.descriptor);
  try {
    await unbundleGitBundleToRef({
      repoRoot: input.rootDir,
      bundlePath,
      expectedCommitSha: mergeSha!,
      targetRef: mergeBundleRef(mergeSha!),
      maxBytes: FLEET_UPLOAD_MAX_BYTES,
      ...(baselineRef && baselineRef !== EMPTY_TREE_SHA ? { deliveryBaselineSha: baselineRef } : {}),
      requireMergeCommit: true,
      targetBaseRef: targetRef,
      extraVerify: () => {
        const effectiveDeliverySha =
          rebaseEquivalent !== undefined &&
          execution!.submission!.productionDelta?.baseSha !== undefined &&
          rebaseEquivalent.frozen === submissionCommitSha &&
          rebaseEquivalentDelivery(
            input.rootDir,
            execution!.submission!.productionDelta.baseSha,
            submissionCommitSha!,
            rebaseEquivalent.base,
            rebaseEquivalent.head,
          )
            ? rebaseEquivalent.head
            : submissionCommitSha!;
        const containment = deliveryContainment(input.rootDir, baselineRef, effectiveDeliverySha, mergeSha!);
        if (containment !== "contained")
          throw new Error(
            `Merge commit ${mergeSha} does not contain submitted delivery ${effectiveDeliverySha} (${containment}).`,
          );
      },
    });
  } catch (error) {
    throw rejectFault(`Completion merge bundle rejected: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function prepareCenterTaskDeliveryCommand(input: {
  readonly context: FleetLeaseClaimsContext;
  readonly rootDir: string;
  readonly nodeId: string;
  readonly repoId: string;
  readonly personId: string;
  readonly command: FleetTaskAction;
  readonly deliveryBundle: FleetDescriptor | undefined;
  readonly bundleGenerations: ReadonlyMap<string, number> | undefined;
  readonly authorize: (kind: "task-submit" | "task-complete", taskId: string) => Promise<boolean>;
  readonly readTask: (taskId: string) => Promise<{ readonly outcome: string; readonly evidence?: string | null }>;
  readonly readDeliverySettings: () => Promise<RepositorySettingsV1["delivery"]>;
}): Promise<FleetTaskAction> {
  const command = input.command;
  if (command.kind !== "task-submit" && command.kind !== "task-complete") return command;
  if (typeof command.taskId !== "string") return command;
  if (command.kind === "task-complete" && !input.deliveryBundle) return command;

  const allowed = await input.authorize(command.kind, command.taskId);
  if (!allowed) {
    if (input.deliveryBundle)
      discardOwnedClaims(
        input.context,
        input.nodeId,
        input.repoId,
        [{ candidate: input.deliveryBundle }],
        input.bundleGenerations,
      );
    throw new FleetFault("authorization_denied", "Task delivery is not authorized.");
  }
  const shown = await input.readTask(command.taskId);
  if (shown.outcome !== "applied" || typeof shown.evidence !== "string") {
    if (input.deliveryBundle)
      discardOwnedClaims(
        input.context,
        input.nodeId,
        input.repoId,
        [{ candidate: input.deliveryBundle }],
        input.bundleGenerations,
      );
    throw new FleetFault("task_read_failed", "Cannot read the delivery task.");
  }
  const snapshot = JSON.parse(shown.evidence) as FleetDeliveryTask;
  try {
    if (command.kind === "task-complete") {
      await applyCompleteDeliveryBundle({
        context: input.context,
        rootDir: input.rootDir,
        nodeId: input.nodeId,
        repoId: input.repoId,
        taskId: command.taskId,
        snapshot,
        requestedExecutionId: typeof command.executionId === "string" ? command.executionId : undefined,
        descriptor: input.deliveryBundle!,
        bundleGenerations: input.bundleGenerations,
        readDeliverySettings: input.readDeliverySettings,
      });
      return command;
    }
    const worktreeWorkspace = snapshot.workspace?.kind === "worktree";
    if (worktreeWorkspace && snapshot.lease) {
      const executionId = assertFleetDeliveryHolder(snapshot, {
        nodeId: input.nodeId,
        personId: input.personId,
        ...(typeof command.executionId === "string" ? { executionId: command.executionId } : {}),
      });
      const requestedCommit = typeof command.commitSha === "string" ? command.commitSha : undefined;
      const commitSha = input.deliveryBundle
        ? await applySubmitDeliveryBundle({
            context: input.context,
            rootDir: input.rootDir,
            nodeId: input.nodeId,
            repoId: input.repoId,
            taskId: command.taskId,
            snapshot,
            executionId,
            requestedCommitSha: requestedCommit,
            descriptor: input.deliveryBundle,
            bundleGenerations: input.bundleGenerations,
          })
        : await fetchWorkerDelivery(input.rootDir, command.taskId, requestedCommit).catch((error: unknown) => {
            throw new FleetFault("delivery_fetch_failed", runtimeErrorMessage(error));
          });
      return { ...command, executionId, commitSha };
    }
    if (input.deliveryBundle)
      discardOwnedClaims(
        input.context,
        input.nodeId,
        input.repoId,
        [{ candidate: input.deliveryBundle }],
        input.bundleGenerations,
      );
    return command;
  } catch (error) {
    const code = runtimeErrorCode(error);
    if (code && ["lease_holder_mismatch", "delivery_fetch_failed", "delivery_missing"].includes(code))
      throw new FleetFault(code, runtimeErrorMessage(error));
    throw error;
  }
}
