import { AsyncLocalStorage } from "node:async_hooks";
import {
  actionAuthorizationTarget,
  AuthorizationScopeMismatchError,
  createWriteAuthorizationBoundary,
  resourceScopeForAuthorizedWrite,
  type AuthorizedCapability,
  type AuthorizedTargetCheck,
  type AuthorizedWriteScopeInput,
  type CanonicalEventStore,
} from "@harness-anything/kernel";
import { isTaskEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events";
import { evaluateRepoCellAction } from "./repo-cell-authorization.ts";
import type { RepoCellApiContext, RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";

type WriteCoordinates = Pick<AuthorizedWriteScopeInput, "tenantId" | "projectId" | "writerEpoch">;
type WriteRequest = Parameters<typeof evaluateRepoCellAction>[0] & { readonly coordinates?: WriteCoordinates };

export function repoCellWriteCoordinates(input: RepoCellApiContext["input"]): WriteCoordinates {
  return {
    tenantId: input.storage?.scope?.tenantId,
    projectId: input.storage?.scope?.projectId,
    writerEpoch: input.defaultWriterEpochFence?.epoch,
  };
}

function scopeInput(action: RepoTaskAction, binding: RepoCellBinding, repoId: string, coordinates?: WriteCoordinates) {
  return {
    action: action.kind,
    repoId,
    actor: binding.actor,
    targetEntityRef: actionAuthorizationTarget(action),
    tenantId: binding.executionPrincipal?.tenantId ?? coordinates?.tenantId,
    projectId: binding.executionPrincipal?.projectId ?? coordinates?.projectId,
    claimFence: binding.executionPrincipal?.claimFence,
    writerEpoch:
      binding.writerEpoch ??
      binding.writerEpochFence?.epoch ??
      binding.executionPrincipal?.writerEpoch ??
      coordinates?.writerEpoch,
  };
}

const boundary = createWriteAuthorizationBoundary(
  (request: WriteRequest) => evaluateRepoCellAction(request),
  (decision, { action, binding, repoId, coordinates }) => ({
    ...scopeInput(action, binding, repoId, coordinates),
    actor: decision.actor,
    targetEntityRef: decision.subject,
  }),
);

export const authorizeRepoCellWrite = boundary.authorize;

const activeWrite = new AsyncLocalStorage<{
  readonly store: CanonicalEventStore;
  readonly capability: AuthorizedCapability;
  readonly target: AuthorizedTargetCheck;
  readonly explicitTaskCommand: boolean;
}>();

export function withAuthorizedRepoCellWrite<Result>(
  store: CanonicalEventStore,
  capability: AuthorizedCapability,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  repoId: string,
  execute: () => Result,
  coordinates?: WriteCoordinates,
): Result {
  // Services share the cell's store. Carry the command's token to every append in that turn.
  const target = resourceScopeForAuthorizedWrite(scopeInput(action, binding, repoId, coordinates));
  const explicitTaskCommand = action.kind.startsWith("task-") && typeof action.taskId === "string";
  return activeWrite.run({ store, capability, target, explicitTaskCommand }, execute);
}

export function guardRepoCellWriteStore<Store extends CanonicalEventStore>(
  store: Store,
  repoId: string,
  currentCoordinates?: () => WriteCoordinates,
): Store {
  const guarded = {
    ...store,
    append: (bundle: Parameters<CanonicalEventStore["append"]>[0]) => {
      const write = activeWrite.getStore();
      const persist = () => store.append(bundle);
      // Attach, recovery and replication also use this store outside command publication.
      if (write === undefined) return persist();
      if (write.store !== guarded || write.target.repoId !== repoId)
        throw new AuthorizationScopeMismatchError("repoId");
      const { event } = bundle,
        coordinates = currentCoordinates?.(),
        actual = {
          ...write.target,
          tenantId: coordinates?.tenantId ?? write.target.tenantId,
          projectId: coordinates?.projectId ?? write.target.projectId,
          writerEpoch: coordinates?.writerEpoch ?? write.target.writerEpoch,
        };
      if (
        isTaskEvent(event) &&
        (write.explicitTaskCommand || actual.targetEntityRef.startsWith("task/")) &&
        actual.targetEntityRef !== `task/${event.taskId}`
      )
        throw new AuthorizationScopeMismatchError("targetEntityRef");
      return boundary.commit(write.capability, actual, persist);
    },
  };
  return guarded;
}
