import { AsyncLocalStorage } from "node:async_hooks";
import {
  actionAuthorizationTarget,
  AuthorizationScopeMismatchError,
  createWriteAuthorizationBoundary,
  resourceScopeForAuthorizedWrite,
  type AuthorizationDecision,
  type AuthorizedCapability,
  type AuthorizedTargetCheck,
  type AuthorizedWriteScopeInput,
  type CanonicalEventStore,
} from "@harness-anything/kernel";
import { isTaskEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events";
import { observePollCommit } from "./repo-cell-write-poll.ts";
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
      binding.writerEpochFence?.epoch ??
      coordinates?.writerEpoch ??
      binding.writerEpoch ??
      binding.executionPrincipal?.writerEpoch,
  };
}

const evaluatedByRequest = new WeakMap<WriteRequest, AuthorizationDecision | null>();

const boundary = createWriteAuthorizationBoundary(
  async (request: WriteRequest) => {
    const evaluated = evaluatedByRequest.get(request);
    if (evaluated) {
      evaluatedByRequest.set(request, null);
      return evaluated;
    }
    return evaluateRepoCellAction(request);
  },
  (decision, { action, binding, repoId, coordinates }) => ({
    ...scopeInput(action, binding, repoId, coordinates),
    actor: decision.actor,
    targetEntityRef: decision.subject,
  }),
);

const issuedForDecision = new WeakMap<AuthorizationDecision, AuthorizedCapability>();

export async function authorizeRepoCellWrite(request: WriteRequest) {
  const result = await boundary.authorize(request);
  if (result.capability) issuedForDecision.set(result.decision, result.capability);
  return result;
}

export async function evaluateRepoCellWriteAction(request: WriteRequest): Promise<AuthorizationDecision> {
  const decision = await evaluateRepoCellAction(request);
  const ticket: WriteRequest = { ...request };
  evaluatedByRequest.set(ticket, decision);
  const { capability } = await boundary.authorize(ticket);
  if (capability) issuedForDecision.set(decision, capability);
  return decision;
}

export interface ActiveRepoCellWrite {
  readonly store: CanonicalEventStore;
  readonly capability: AuthorizedCapability;
  readonly target: AuthorizedTargetCheck;
  readonly explicitTaskCommand: boolean;
}

const activeWrite = new AsyncLocalStorage<ActiveRepoCellWrite>();

export function currentAuthorizedRepoCellWrite(): ActiveRepoCellWrite | undefined {
  return activeWrite.getStore();
}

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

export function enterAuthorizedRepoCellWrite(
  store: CanonicalEventStore,
  decision: AuthorizationDecision,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  repoId: string,
  coordinates?: WriteCoordinates,
): ActiveRepoCellWrite | undefined {
  const previous = activeWrite.getStore();
  const capability = issuedForDecision.get(decision);
  if (!capability) throw new AuthorizationScopeMismatchError("capability");
  const target = resourceScopeForAuthorizedWrite(scopeInput(action, binding, repoId, coordinates));
  const explicitTaskCommand = action.kind.startsWith("task-") && typeof action.taskId === "string";
  activeWrite.enterWith({ store, capability, target, explicitTaskCommand });
  return previous;
}

export function exitAuthorizedRepoCellWrite(previous?: ActiveRepoCellWrite): void {
  activeWrite.enterWith(previous as never);
}

export function guardRepoCellWriteStore<Store extends CanonicalEventStore>(
  store: Store,
  repoId: string,
  currentCoordinates?: () => WriteCoordinates,
): Store {
  const guarded: Store = {
    ...store,
    append: (bundle: Parameters<CanonicalEventStore["append"]>[0]) => {
      const write = activeWrite.getStore();
      const persist = () => observePollCommit(guarded, bundle, store.append(bundle));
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
