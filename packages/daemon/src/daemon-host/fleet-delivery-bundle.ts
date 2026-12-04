import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { currentExecutionCuts, isNativeExecution, type ExecutionV1 } from "@harness-anything/kernel";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { createIncrementalGitBundle, localGitObjectRefStoreAsync, removeFileDurably } from "@harness-anything/storage";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import {
  readFleetOperationalClient,
  readFleetRepositoryMetadataClient,
  runFleetEdgeFileUploadClient,
  type FleetPeerOptions,
} from "./fleet-edge-write.ts";
import { FLEET_SESSION_CAPABILITY, FLEET_UPLOAD_MAX_BYTES, type FleetDescriptor } from "./fleet/command-protocol.ts";

const FLEET_DELIVERY_BUNDLE_MEDIA_TYPE = "application/vnd.harness.git-bundle";

type EdgeSnapshot = {
  readonly task?: { readonly iteration?: number } | null;
  readonly workspace?: { readonly kind?: string; readonly path?: string } | null;
  readonly executions: readonly ExecutionV1[];
};

export function edgePrefersFleetDeliveryBundle(repoId: string, workspaceRoot: string, userRoot?: string): boolean {
  if (process.env.HARNESS_FLEET_DELIVERY_BUNDLE === "1") return true;
  return readFleetEdgeConfig(userRoot ?? daemonUserRoot(), repoId, workspaceRoot)?.deliveryBundle === true;
}

async function bundleAndUploadCommit(input: {
  readonly peer: FleetPeerOptions;
  readonly repoRoot: string;
  readonly headCommit: string;
  readonly excludeCommits: readonly string[];
}): Promise<FleetDescriptor> {
  const bundlePath = path.join(tmpdir(), `ha-fleet-bundle-${process.pid}-${randomUUID()}.bundle`);
  try {
    await createIncrementalGitBundle({
      repoRoot: input.repoRoot,
      headCommit: input.headCommit,
      outputPath: bundlePath,
      maxBytes: FLEET_UPLOAD_MAX_BYTES,
      excludeCommits: input.excludeCommits,
    });
    return await runFleetEdgeFileUploadClient({
      ...input.peer,
      filePath: bundlePath,
      mediaType: FLEET_DELIVERY_BUNDLE_MEDIA_TYPE,
      maxBytes: FLEET_UPLOAD_MAX_BYTES,
      timeoutMs: daemonProtocolFleetPolicy.defaultValue.fleet.taskContentTimeoutMs,
    });
  } finally {
    if (existsSync(bundlePath)) removeFileDurably(bundlePath);
  }
}

async function readCenterTaskSnapshot(peer: FleetPeerOptions, taskId: string): Promise<EdgeSnapshot | null> {
  const shown = await readFleetOperationalClient({
    ...peer,
    method: "repo.task.show",
    payload: { taskId },
  });
  if (shown.outcome !== "applied" || typeof shown.evidence !== "string") return null;
  return JSON.parse(shown.evidence) as EdgeSnapshot;
}

export async function prepareEdgeSubmitDeliveryBundle(input: {
  readonly peer: FleetPeerOptions;
  readonly viewRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly workspaceRoot: string;
  readonly principalId?: string;
  readonly taskId: string;
  readonly commitSha: string;
  readonly executionId?: string;
}): Promise<FleetDescriptor | null> {
  const metadata = await readFleetRepositoryMetadataClient({
    ...input.peer,
    sessionCapabilities: [
      ...new Set([...(input.peer.sessionCapabilities ?? []), FLEET_SESSION_CAPABILITY.deliveryBundle]),
    ],
    includeGitMetadata: true,
    actionKind: "task-submit",
    taskId: input.taskId,
  });
  if (metadata.deliveryBundleSupported !== true) return null;
  const snapshot = await readCenterTaskSnapshot(input.peer, input.taskId);
  const execution = snapshot?.executions.find((entry) =>
    input.executionId !== undefined
      ? entry.executionId === input.executionId
      : entry.iteration === snapshot.task?.iteration,
  );
  const baseline = execution && isNativeExecution(execution) ? execution.deliveryBaseline : undefined;
  const excludeCommits = [
    ...(baseline?.kind === "commit" ? [baseline.commitSha] : []),
    ...(metadata.defaultBranchCommit ? [metadata.defaultBranchCommit] : []),
  ];
  const bundleRoot =
    snapshot?.workspace?.kind === "worktree" && typeof snapshot.workspace.path === "string"
      ? path.join(input.workspaceRoot, snapshot.workspace.path)
      : input.workspaceRoot;
  return bundleAndUploadCommit({
    peer: input.peer,
    repoRoot: bundleRoot,
    headCommit: input.commitSha,
    excludeCommits,
  });
}

function findMergeTarget(
  snapshot: EdgeSnapshot | null,
  executionId: string | undefined,
): { readonly execution: ExecutionV1; readonly mergeSha: string } | null {
  if (!snapshot) return null;
  const cuts = currentExecutionCuts(snapshot as unknown as Parameters<typeof currentExecutionCuts>[0]);
  const execution = executionId
    ? cuts.find((entry) => entry.executionId === executionId)
    : cuts.length === 1
      ? cuts[0]
      : undefined;
  if (!execution) return null;
  const mergeSha =
    execution.schema === "execution/v1"
      ? execution.annotations?.findLast((entry) => /^merge_commit_sha:[0-9a-f]{40}$/u.test(entry.note))?.note.slice(17)
      : undefined;
  return mergeSha ? { execution, mergeSha } : null;
}

export async function prepareEdgeCompleteDeliveryBundle(input: {
  readonly peer: FleetPeerOptions;
  readonly viewRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly workspaceRoot: string;
  readonly principalId?: string;
  readonly taskId: string;
  readonly executionId?: string;
}): Promise<FleetDescriptor | null> {
  const target = findMergeTarget(await readCenterTaskSnapshot(input.peer, input.taskId), input.executionId);
  if (!target) return null;
  const { execution, mergeSha } = target;
  if (!(await localGitObjectRefStoreAsync.hasCommit(input.workspaceRoot, mergeSha))) return null;
  const metadata = await readFleetRepositoryMetadataClient({
    ...input.peer,
    sessionCapabilities: [
      ...new Set([...(input.peer.sessionCapabilities ?? []), FLEET_SESSION_CAPABILITY.deliveryBundle]),
    ],
    includeGitMetadata: true,
    actionKind: "task-complete",
    taskId: input.taskId,
  });
  if (metadata.deliveryBundleSupported !== true) return null;
  const baseline = isNativeExecution(execution) ? execution.deliveryBaseline : undefined;
  const excludeCommits = [
    ...(metadata.defaultBranchCommit ? [metadata.defaultBranchCommit] : []),
    ...(baseline?.kind === "commit" ? [baseline.commitSha] : []),
  ];
  return bundleAndUploadCommit({
    peer: input.peer,
    repoRoot: input.workspaceRoot,
    headCommit: mergeSha,
    excludeCommits,
  });
}
