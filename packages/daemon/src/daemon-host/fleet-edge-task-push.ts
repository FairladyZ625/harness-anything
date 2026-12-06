import { DomainConflictError, type WriteReceipt } from "@harness-anything/kernel";
import { settleHostLocalReceipt } from "@harness-anything/application/internal/commands/write-receipt-settlement.ts";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import { recentAppliedCutForEdge } from "./fleet-edge-task.ts";
import { waitForMinimumCut, withEdgeReadModel } from "./fleet-edge-task-read.ts";
import {
  authorizeRepoActionBinding,
  bindVerifiedExecutorClaim,
  withAuthorizationDecision,
} from "./repo-cell-authorization.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import type { PublicationCredentialInstance } from "./runtime-github-credentials.ts";
import { prepareTaskPushExecution } from "./write-queue-external-reads.ts";

/**
 * Host-local `task-push` execution on a `remote-edge` node: reads task/worktree/submission state
 * from the edge's synchronized replica projection rather than its dormant local RepoCell, while
 * routing through the single `prepareTaskPushExecution` publication port.
 */
export async function runFleetEdgeTaskPush(input: {
  readonly userRoot?: string;
  readonly rootDir: string;
  readonly repoId: string;
  readonly binding: RepoCellBinding;
  readonly action: RepoTaskAction;
  readonly now: string;
  readonly runtimeInstances?: () => readonly PublicationCredentialInstance[];
  readonly prepareDaemonGitEnvironment?: (
    instanceId: string,
    provider: "github" | "gitlab",
    repoId: string,
  ) => Promise<NodeJS.ProcessEnv | null>;
}): Promise<WriteReceipt> {
  const config = readFleetEdgeConfig(input.userRoot ?? daemonUserRoot(), input.repoId);
  if (!config) throw cellCodedError("replica_unavailable", "This edge has no Fleet replica configuration.");
  if (config.repoId !== input.repoId)
    throw cellCodedError("fleet_edge_config_missing", "The edge repository configuration is unavailable.");
  const minCut = recentAppliedCutForEdge(config.viewRoot, input.repoId, config.nodeId);
  if (
    !(await waitForMinimumCut({
      viewRoot: config.viewRoot,
      repoId: input.repoId,
      nodeId: config.nodeId,
      action: input.action as Readonly<Record<string, unknown>>,
      ...(minCut ? { minCut } : {}),
    }))
  )
    throw cellCodedError(
      "write_committed_read_pending",
      "The edge replica has not yet applied the latest write cut; retry task push.",
    );
  const replica = {
      ...config,
      principalId: input.binding.actor.principal.personId,
      includeEntries: false,
    },
    edgeBinding: RepoCellBinding =
      input.binding.executionPrincipal === undefined && input.binding.source === "local"
        ? { ...input.binding, source: { kind: "node", nodeId: config.nodeId } }
        : input.binding;
  const { cut, bound } = withEdgeReadModel(replica, (projection, frame) => ({
    cut: frame.cut,
    bound: bindVerifiedExecutorClaim({
      action: input.action,
      binding: edgeBinding,
      projection,
      now: input.now,
    }),
  }));
  const authorizedBinding = await authorizeRepoActionBinding({
    repoId: input.repoId,
    action: bound.action,
    binding: bound.binding,
    actionId: `task-push:${cut.headDigest}`,
    revision: cut.revision,
    now: input.now,
    readTask: (taskId) => withEdgeReadModel(replica, (projection) => projection.read(taskId).snapshot.task),
  });
  withEdgeReadModel(replica, (_projection, frame) => {
    if (frame.cut.revision < cut.revision)
      throw new DomainConflictError(
        "revision_conflict",
        "The edge replica regressed during authorization; retry task push.",
      );
  });
  const pushPreparedTask = await prepareTaskPushExecution(
    {
      rootDir: input.rootDir,
      repoId: input.repoId,
      now: () => input.now,
      withProjection: (read) => withEdgeReadModel(replica, (projection) => read(projection)),
      readRevision: () => withEdgeReadModel(replica, (_projection, frame) => frame.cut.revision),
      runtimeInstances: input.runtimeInstances,
      prepareDaemonGitEnvironment: input.prepareDaemonGitEnvironment,
      cellCodedError,
    },
    bound.action,
    authorizedBinding,
  );
  const draft = await pushPreparedTask(bound.action, authorizedBinding);
  return settleHostLocalReceipt(
    bound.action,
    withAuthorizationDecision(
      {
        ...draft,
        acceptance: null,
        projection: { state: "pending", cut: null },
        git: { state: "pending", cut: null, commitSha: null },
        worktree: { state: "pending", cut: null },
        replica: { state: "not_configured", cut: null },
        unmetCriteria: [],
        effects: [],
        updatedProjection: null,
        nextActions: [],
      } as unknown as WriteReceipt,
      authorizedBinding.authorizationDecision!,
    ),
  );
}
