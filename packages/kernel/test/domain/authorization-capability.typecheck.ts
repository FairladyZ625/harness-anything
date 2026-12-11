import {
  createWriteAuthorizationBoundary,
  resourceScopeForAuthorizedWrite,
} from "../../src/domain/authorization-capability.ts";

const actor = { principal: { personId: "person_owner" }, executor: null } as const;

const scope = resourceScopeForAuthorizedWrite({
  action: "task-amend",
  repoId: "repo-1",
  actor,
  targetEntityRef: "task/task_a",
  tenantId: "tenant-a",
  projectId: "project-a",
  claimFence: "fence-a",
  writerEpoch: 3,
});

const boundary = createWriteAuthorizationBoundary(
  () => ({ outcome: "allowed" }),
  () => scope,
);
const { capability } = await boundary.authorize(undefined);
if (capability === null) throw new Error("Expected a capability");
boundary.commit(capability, scope, () => 0);

const deleted = resourceScopeForAuthorizedWrite({
  action: "task-delete",
  repoId: "repo-1",
  actor,
  targetEntityRef: "task/task_a",
  tenantId: "tenant-a",
  projectId: "project-a",
  claimFence: "fence-a",
  writerEpoch: 3,
});

// @ts-expect-error a resource scope is not an AuthorizedCapability
boundary.commit(scope, scope, () => 0);

// @ts-expect-error the capability action does not admit task-delete
boundary.commit(capability, deleted, () => 0);
