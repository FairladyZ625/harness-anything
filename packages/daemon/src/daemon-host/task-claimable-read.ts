import { AUTHORIZATION_UNAVAILABLE_CODE } from "./authorization-provider.ts";
import type { AssignmentRelationLike, SettingsV1, TaskProjection } from "@harness-anything/kernel";
import { readClaimableTasks as readApplicationClaimableTasks } from "@harness-anything/application/internal/queries/task-claimable-read.ts";
import { canonicalResourceAncestors, evaluateIdentityPerson } from "./repo-cell-authorization.ts";
import type { TaskAncestorAuthorizationMetadata } from "./repo-cell-authorization.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellBinding } from "./repo-cell-types.ts";

/** A fresh eligibility hint. Starting still re-evaluates permission, assignment and the canonical lease. */
export async function readClaimableTasks(input: {
  readonly repoId: string;
  readonly binding: RepoCellBinding;
  readonly settings: SettingsV1;
  readonly now: string;
  /** A bounded task page. Repository callers route this through guiTasks, which selects
   * scalar index ids before hydrating the requested point set. */
  readonly page: (query: {
    readonly activePackagesOnly: true;
    /** Claimability uses lifecycle status; skip presentation subtree derivation. */
    readonly statusSource: "raw";
    readonly limit: 500;
    readonly cursor?: string;
  }) => Promise<ReturnType<TaskProjection["list"]>>;
  readonly readTask?: (
    taskId: string,
  ) => TaskAncestorAuthorizationMetadata | null | Promise<TaskAncestorAuthorizationMetadata | null>;
  readonly readAssignments?: () => Promise<readonly AssignmentRelationLike[]>;
}) {
  const { binding, repoId } = input,
    source = binding.source,
    centerAuthority = binding.identityAuthorization?.center;
  if (typeof source !== "object" || source.kind !== "node" || !centerAuthority)
    throw cellCodedError("authentication_required", "Claimable tasks require an authenticated execution node.");
  const center = await centerAuthority(),
    personId = binding.actor.principal.personId,
    permission = await evaluateIdentityPerson({
      credential: { session: binding.identityAuthorization!.session },
      personId,
      action: "task-start",
      resource: { kind: "repository", repoId },
    });
  if (permission.reasonCode === AUTHORIZATION_UNAVAILABLE_CODE)
    throw cellCodedError(AUTHORIZATION_UNAVAILABLE_CODE, "Cannot refresh task claim permissions.");
  const teamIds = await center.provider.readPersonTeams(center.accessToken, personId);
  return readApplicationClaimableTasks({
    settings: input.settings,
    now: input.now,
    page: input.page,
    ...(input.readAssignments ? { readAssignments: input.readAssignments } : {}),
    claimant: { personId, nodeId: source.nodeId, teamIds },
    authorizeRepository: async () => permission,
    authorizeTask: async (taskId) => {
      const taskPermission = await evaluateIdentityPerson({
        credential: { session: binding.identityAuthorization!.session },
        personId,
        action: "task-start",
        resource: { kind: "entity", repoId, entityRef: `task/${taskId}` },
        resourceAncestors: await canonicalResourceAncestors(input.readTask, {
          kind: "entity",
          repoId,
          entityRef: `task/${taskId}`,
        }),
      });
      return taskPermission;
    },
    codedError: cellCodedError,
  });
}
