import { cellCodedError } from "./repo-cell-errors.ts";
import { scrubSecretText } from "../runtime-engine/secret-scrub.ts";
import { verifyRuntimeExecutionPrincipal, executionCredentialRejected } from "./runtime-execution-credential.ts";
import { isAuthorizationTransportFailure, authorizationUnavailableFailure } from "./authorization-provider.ts";
import { isCurrentSubmittedWorkerWrite, requireCurrentExecutionScope } from "./runtime-execution-scope.ts";
import { composeDurableActionEnvelope } from "@harness-anything/application/internal/durable-action-envelope";
import path from "node:path";
import {
  currentSubmittedExecutions,
  durableActionKinds,
  actionDeclarations,
  isSameExecution,
  parseEntityRef,
  taskIsDescendantOf,
  stableStringify,
  verifyDelegatedExecutionToken,
  type AuthorizationDecision,
  type AuthorizationResource,
  type DelegatedExecutionToken,
  type DelegatedExecutionTokenReasonCode,
  type DeviceAuthorizationLimits,
  type EntityActionUnmetCriterionV1,
  type WriteReceipt,
  type WriteReceiptDraft,
  type EntityRef,
  type ReceiptDiagnostic,
  type TaskProjection,
  type TaskProjectionQueries,
  type TaskV2,
  isWorkRoot,
  baseEntityPolicyActions,
  isArtifactActionIngressKind,
  registeredArtifactActionPolicyActions,
} from "@harness-anything/kernel";
import type { ExecutionDelegationRecord } from "@harness-anything/kernel";
import { authorizeAction } from "./authorization.ts";
import type { AuthorizationPermissionDecision } from "@harness-anything/kernel";
import type { RepoCellBinding, RepoTaskAction, TaskAuthorizationMetadata } from "./repo-cell-types.ts";
import { authorizationFetch } from "./tls-ca-certificate.ts";

const repositoryTarget: EntityRef = "settings/repository";
const unattendedApprovalActions = new Set(["task-review-consent", "task-complete", "task-land"]);
const nonEmptyList = (items: readonly string[]): boolean => Boolean(items.length);

/** Resolve the provider-neutral credential carried by the authenticated repository request. */
export function onlineAuthorizationCredential(input: { readonly binding: RepoCellBinding }) {
  const credential = input.binding.identityAuthorization;
  return credential;
}

export async function evaluateRepoCellAction(input: {
  readonly action: RepoTaskAction;
  readonly binding: RepoCellBinding;
  readonly actionId: string;
  readonly repoId: string;
  readonly revision: number;
  readonly now: string;
  readonly targetOverride?: EntityRef;
  readonly readTask?: (
    taskId: string,
  ) => TaskAncestorAuthorizationMetadata | null | Promise<TaskAncestorAuthorizationMetadata | null>;
  readonly fetchPort?: typeof fetch;
}): Promise<AuthorizationDecision> {
  const target = input.targetOverride ?? actionTarget(input.action),
    policyAction = policyActionForTarget(input.action, target, input.binding.artifactKindResolver);
  const envelope = composeDurableActionEnvelope({
    actionId: input.actionId,
    kind: input.action.kind,
    target,
    actor: input.binding.actor,
    authorizationRef: authorizationRefForBinding(input.binding),
    idempotencyKey: typeof input.action.idempotencyKey === "string" ? input.action.idempotencyKey : input.actionId,
  });
  const resource: AuthorizationResource =
    target === repositoryTarget
      ? { kind: "repository", repoId: input.repoId }
      : { kind: "entity", repoId: input.repoId, entityRef: target };
  // A stated kind the runtime cannot resolve has no declared <kind>/<action> scope. Fail closed
  // with the domain code so callers see the kind problem, not a generic policy denial.
  if (isArtifactActionIngressKind(input.action.kind) && policyAction === input.action.kind)
    return identityDecision(
      envelope,
      `canonical:${input.revision}`,
      "denied",
      "entity_kind_not_found",
      resource,
      authorizationRefForBinding(input.binding),
      "authorization-provider",
      policyAction,
    );
  const credential = onlineAuthorizationCredential(input);
  if (!credential) {
    return authorizeRepoCellAction({
      ...input,
      binding: { ...input.binding, authorizationDecision: undefined },
    });
  }
  const decision = await evaluateOnlinePersonAction({
      credential,
      binding: input.binding,
      envelope,
      action: policyAction,
      resource,
      evaluatedAtCut: `canonical:${input.revision}`,
      // `task-create` names a task that does not exist in the projection yet; looking up its
      // entityRef in `canonicalResourceAncestors` would always miss while burning SQL rows.
      readTask: input.targetOverride === undefined && input.action.kind === "task-create" ? undefined : input.readTask,
      fetchPort: input.fetchPort,
    }),
    token = input.binding.delegatedExecutionToken;
  return token
    ? {
        ...decision,
        bindingsUsed: [
          ...decision.bindingsUsed,
          {
            proof: "delegated-execution-token",
            tokenId: token.tokenId,
            issuerPersonId: token.issuer.personId,
            runtimeSessionId: token.delegate.runtimeSessionId,
          },
        ],
      }
    : decision;
}

async function verifyExecutionPrincipalOnce(input: {
  readonly credential: NonNullable<ReturnType<typeof onlineAuthorizationCredential>>;
  readonly binding: RepoCellBinding;
  readonly fetchPort?: typeof fetch;
}): Promise<void> {
  if (!input.binding.executionPrincipal) return;
  if (!input.credential.center) throw executionCredentialRejected();
  try {
    await verifyRuntimeExecutionPrincipal(
      await input.credential.center(),
      input.binding.executionPrincipal,
      input.fetchPort,
    );
  } catch (error) {
    if (!isAuthorizationTransportFailure(error)) throw error;
    throw authorizationUnavailableFailure(error, "verifying the runtime execution credential");
  }
}

export async function evaluateOnlinePersonAction(input: {
  readonly credential: NonNullable<ReturnType<typeof onlineAuthorizationCredential>>;
  readonly binding: RepoCellBinding;
  readonly envelope: ReturnType<typeof composeDurableActionEnvelope>;
  readonly action: string;
  readonly resource: AuthorizationResource;
  readonly evaluatedAtCut: string;
  readonly readTask?: (
    taskId: string,
  ) => TaskAncestorAuthorizationMetadata | null | Promise<TaskAncestorAuthorizationMetadata | null>;
  readonly fetchPort?: typeof fetch;
}): Promise<AuthorizationDecision> {
  await verifyExecutionPrincipalOnce(input);
  const resourceAncestors = await canonicalResourceAncestors(input.readTask, input.resource);
  const result = await evaluateIdentityPerson({
    credential: input.credential,
    personId: input.envelope.actor.principal.personId,
    action: input.action,
    resource: input.resource,
    resourceAncestors,
    policyRef: input.envelope.authorizationRef,
    fetchPort: input.fetchPort,
  });
  const decision = identityDecision(
    input.envelope,
    input.evaluatedAtCut,
    result.outcome,
    result.reasonCode,
    input.resource,
    result.policyRef,
    result.authority,
    input.action,
  );
  return constrainDecisionByDevice(input, decision, resourceAncestors);
}

async function constrainDecisionByDevice(
  input: {
    readonly credential: NonNullable<ReturnType<typeof onlineAuthorizationCredential>>;
    readonly binding: RepoCellBinding;
    readonly envelope: ReturnType<typeof composeDurableActionEnvelope>;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly fetchPort?: typeof fetch;
  },
  decision: AuthorizationDecision,
  resourceAncestors: readonly AuthorizationResource[],
): Promise<AuthorizationDecision> {
  if (decision.outcome === "denied") return decision;
  if (input.binding.executionPrincipal && unattendedApprovalActions.has(input.envelope.kind))
    return deviceDenied(
      decision,
      "unattended_approval_forbidden",
      "Run this approval or completion from a signed-in person session.",
    );
  if (typeof input.binding.source !== "object" || input.binding.source.kind !== "node") return decision;
  if (!input.credential.center) return decision;
  const center = await input.credential.center(),
    node = await center.provider.readNode(center.accessToken, input.binding.source.nodeId),
    limits: DeviceAuthorizationLimits | undefined = node?.limits;
  if (!node || !limits) return decision;
  if (limits.forbiddenActions.includes(input.envelope.kind) || limits.forbiddenActions.includes(input.action))
    return deviceDenied(
      decision,
      "device_action_forbidden",
      `Ask the device owner to review the ${input.envelope.kind} device restriction.`,
    );
  if (input.resource.kind === "fleet") {
    if (nonEmptyList(limits.allowedRepositories))
      return deviceDenied(
        decision,
        "device_repository_forbidden",
        "Run this action against a repository allowed by the device owner.",
      );
    if (nonEmptyList(limits.allowedWorkRefs))
      return deviceDenied(
        decision,
        "device_work_forbidden",
        "Run this action within a Work allowed by the device owner.",
      );
  } else {
    const repoId = input.resource.repoId;
    if (nonEmptyList(limits.allowedRepositories) && !limits.allowedRepositories.includes(repoId))
      return deviceDenied(decision, "device_repository_forbidden", "Ask the device owner to allow this repository.");
    if (nonEmptyList(limits.allowedWorkRefs)) {
      const workRefs = [input.resource, ...resourceAncestors]
        .filter(
          (resource): resource is Extract<AuthorizationResource, { kind: "entity" }> => resource.kind === "entity",
        )
        .map((resource) => resource.entityRef)
        .filter((ref) => ref.startsWith("work/"));
      if (!workRefs.some((ref) => limits.allowedWorkRefs.includes(ref)))
        return deviceDenied(
          decision,
          "device_work_forbidden",
          "Run this action within a Work allowed by the device owner.",
        );
    }
  }
  if (node.personId === input.envelope.actor.principal.personId) return decision;
  const owner = await center.provider.authorizePerson({
    adminAccessToken: center.accessToken,
    personId: node.personId,
    action: input.action,
    resource: input.resource,
    resourceAncestors,
  });
  return owner.outcome === "allowed"
    ? decision
    : deviceDenied(
        decision,
        "device_owner_permission_required",
        "Ask the device owner to obtain this action permission before using the device.",
      );
}

function deviceDenied(decision: AuthorizationDecision, reasonCode: string, nextAction: string): AuthorizationDecision {
  return Object.freeze({
    ...decision,
    outcome: "denied",
    reasonCodes: Object.freeze([...decision.reasonCodes, reasonCode]),
    nextActions: Object.freeze([...decision.nextActions, nextAction]),
  });
}

/**
 * Evaluate a batch of resources for one acting person and action in a single request-scoped pass:
 * execution principal and user-session validation run once, Work ancestors resolve in O(depth + N),
 * and providers supporting batch evaluation deduplicate shared covering resources while stopping on
 * the first denial (fail-closed).
 */
export async function evaluateOnlinePersonActionBatch(input: {
  readonly credential: NonNullable<ReturnType<typeof onlineAuthorizationCredential>>;
  readonly binding: RepoCellBinding;
  readonly action: string;
  readonly evaluatedAtCut: string;
  readonly targets: readonly {
    readonly envelope: ReturnType<typeof composeDurableActionEnvelope>;
    readonly resource: AuthorizationResource;
  }[];
  readonly readTask?: (
    taskId: string,
  ) => TaskAncestorAuthorizationMetadata | null | Promise<TaskAncestorAuthorizationMetadata | null>;
  readonly fetchPort?: typeof fetch;
}): Promise<AuthorizationDecision> {
  await verifyExecutionPrincipalOnce(input);
  const ancestorsByTarget = await resolveTaskResourceAncestorsBatch(
    input.readTask,
    input.targets.map((target) => target.resource),
  );
  const firstEnvelope = input.targets[0]!.envelope;
  const results = await evaluateOnlinePersonTargets({
    credential: input.credential,
    personId: firstEnvelope.actor.principal.personId,
    action: input.action,
    targets: input.targets.map((target, index) => ({
      resource: target.resource,
      resourceAncestors: ancestorsByTarget[index]!,
    })),
    policyRef: firstEnvelope.authorizationRef,
    fetchPort: input.fetchPort,
    shortCircuit: true,
  });
  let lastDecision: AuthorizationDecision | undefined;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index]!,
      target = input.targets[index]!;
    const decision = buildOnlineAuthorizationDecision(
      target.envelope,
      input.evaluatedAtCut,
      result.outcome,
      result.reasonCode,
      target.resource,
      result.policyRef,
      result.authority,
      input.action,
    );
    const constrained = await constrainDecisionByDevice(
      { ...input, envelope: target.envelope, resource: target.resource },
      decision,
      ancestorsByTarget[index]!,
    );
    lastDecision = constrained;
    if (constrained.outcome === "denied") return constrained;
  }
  return lastDecision!;
}

/**
 * Resolve a shared ingress to the Policy action it actually exercises. Pin/unpin name the base
 * Action of the target EntityRef's kind; the four artifact CRUD routes name the compiled Artifact
 * kind's own `<kind>/<action>` scope, resolved from the runtime declaration.
 */
export function policyActionForTarget(
  action: RepoTaskAction,
  _target: EntityRef,
  artifactKindResolver?: (kind: string) => string | null,
): string {
  if (
    action.kind === "runtime-spawn" &&
    typeof action.executionRuntimeIngress === "object" &&
    action.executionRuntimeIngress !== null &&
    "kind" in action.executionRuntimeIngress &&
    action.executionRuntimeIngress.kind === "runtime-run"
  )
    return "runtime-run";
  if (
    action.kind === "entity-import" ||
    action.kind === "entity-update" ||
    action.kind === "entity-archive" ||
    action.kind === "entity-delete"
  ) {
    const requested = typeof action.entityKind === "string" ? action.entityKind : null,
      kind = requested === null ? null : (artifactKindResolver?.(requested) ?? stableArtifactKind(requested));
    // No stable identity means no declared <kind>/<action> scope: fail closed to the ingress kind,
    // which no declaration or Policy group grants.
    return kind === null ? action.kind : `${kind}/${action.kind.slice("entity-".length)}`;
  }
  if (action.kind !== "entity-pin" && action.kind !== "entity-unpin") return action.kind;
  const parsed = parseEntityRef(_target);
  if (!parsed) return action.kind;
  return `${parsed.kind}/${action.kind === "entity-pin" ? "pin" : "unpin"}`;
}

const stableArtifactKindPattern = /^entity-kind\/KND-[0-9a-f]{32}$/u;
const stableArtifactKind = (kind: string): string | null => (stableArtifactKindPattern.test(kind) ? kind : null);

/** Resolve Work ancestors from the current writer projection; caller payloads cannot supply them. */
export async function canonicalResourceAncestors(
  read:
    | ((taskId: string) => TaskAncestorAuthorizationMetadata | null | Promise<TaskAncestorAuthorizationMetadata | null>)
    | undefined,
  resource: AuthorizationResource,
): Promise<readonly AuthorizationResource[]> {
  if (!read || resource.kind !== "entity" || !resource.entityRef.startsWith("task/")) return [];
  const target = await read(resource.entityRef.slice("task/".length)),
    ancestors: AuthorizationResource[] = [],
    seen = new Set<string>();
  let taskId = target?.metadata?.parentTaskId ?? null;
  for (; taskId !== null; ) {
    if (seen.has(taskId)) return [];
    seen.add(taskId);
    const task = await read(taskId);
    if (!task) break;
    const parentTaskId = task.metadata?.parentTaskId ?? null;
    if (isWorkRoot(task.taskClass, parentTaskId, 1))
      ancestors.push({ kind: "entity", repoId: resource.repoId, entityRef: `task/${taskId}` });
    taskId = parentTaskId;
  }
  return ancestors;
}

export type TaskAncestorAuthorizationMetadata = {
  readonly taskClass: TaskV2["taskClass"];
  readonly metadata?: { readonly parentTaskId?: string | null };
};

const DEEP_ANCESTRY_FULL_INDEX_HOPS = 8;

export interface TaskAuthorizationAncestryCutCache {
  readonly cutKey: string;
  readonly rows: Map<string, TaskAuthorizationMetadata | null>;
  fullLoaded: boolean;
}

/**
 * Resolve the complete parent-chain metadata closure for a batch of taskIds inside one projection session.
 * Shallow trees use indexed point-set queries per hop; deep chains (>8 hops) load the cut's task index once
 * and reuse it across reads at the same ready cut so repeated batch reads run in O(1) queries.
 */
export function collectTaskAuthorizationAncestry(
  projection: Pick<TaskProjectionQueries, "readCut" | "readTaskIndex">,
  taskIds: readonly string[],
  existingCache?: TaskAuthorizationAncestryCutCache,
): {
  readonly rows: readonly TaskAuthorizationMetadata[];
  readonly cache: TaskAuthorizationAncestryCutCache | undefined;
} {
  const uniqueTaskIds = [...new Set(taskIds)];
  if (uniqueTaskIds.length === 0) return { rows: [], cache: existingCache };
  const cut = projection.readCut(),
    cacheable = cut.status === "ready",
    cutKey = `${cut.sourceRevision}:${cut.watermark}`,
    cache: TaskAuthorizationAncestryCutCache =
      cacheable && existingCache?.cutKey === cutKey
        ? existingCache
        : { cutKey, rows: new Map<string, TaskAuthorizationMetadata | null>(), fullLoaded: false };
  let frontier = uniqueTaskIds.filter((taskId) => !cache.rows.has(taskId));
  let hops = 0;
  while (frontier.length > 0 && !cache.fullLoaded) {
    if (hops >= DEEP_ANCESTRY_FULL_INDEX_HOPS) {
      for (const row of projection.readTaskIndex({}).rows) {
        cache.rows.set(row.taskId, {
          taskId: row.taskId,
          parentTaskId: row.parentTaskId,
          taskClass: row.taskClass,
        });
      }
      cache.fullLoaded = true;
      break;
    }
    const found = new Map(
      projection
        .readTaskIndex({ taskIds: frontier })
        .rows.map(({ taskId, parentTaskId, taskClass }) => [taskId, { taskId, parentTaskId, taskClass }]),
    );
    const nextFrontier: string[] = [];
    const queued = new Set<string>();
    for (const taskId of frontier) {
      const row = found.get(taskId) ?? null;
      cache.rows.set(taskId, row);
      const parentTaskId = row?.parentTaskId ?? null;
      if (parentTaskId !== null && !cache.rows.has(parentTaskId) && !queued.has(parentTaskId)) {
        queued.add(parentTaskId);
        nextFrontier.push(parentTaskId);
      }
    }
    frontier = nextFrontier;
    hops += 1;
  }
  const closure: TaskAuthorizationMetadata[] = [];
  const visited = new Set<string>();
  const stack = [...uniqueTaskIds];
  while (stack.length > 0) {
    const taskId = stack.pop()!;
    if (visited.has(taskId)) continue;
    visited.add(taskId);
    const row = cache.rows.get(taskId) ?? null;
    if (row === null) continue;
    closure.push(row);
    if (row.parentTaskId !== null && !visited.has(row.parentTaskId)) stack.push(row.parentTaskId);
  }
  return { rows: closure, cache: cacheable ? cache : existingCache };
}

/**
 * Resolve Work ancestors for a batch of resources in O(depth + N) using memoized bottom-up traversal,
 * preserving exact canonicalResourceAncestors semantics (including fail-closed cycle elimination).
 */
export async function resolveTaskResourceAncestorsBatch(
  read:
    | ((taskId: string) => TaskAncestorAuthorizationMetadata | null | Promise<TaskAncestorAuthorizationMetadata | null>)
    | undefined,
  resources: readonly AuthorizationResource[],
): Promise<readonly (readonly AuthorizationResource[])[]> {
  if (!read || resources.length === 0) return resources.map(() => []);
  const metadataCache = new Map<string, TaskAncestorAuthorizationMetadata | null>();
  const load = async (taskId: string): Promise<TaskAncestorAuthorizationMetadata | null> => {
    if (metadataCache.has(taskId)) return metadataCache.get(taskId) ?? null;
    const value = await read(taskId);
    metadataCache.set(taskId, value);
    return value;
  };
  const workAncestorsByTask = new Map<string, readonly string[] | null>();
  const resolveAncestors = async (taskId: string): Promise<readonly string[] | null> => {
    const cached = workAncestorsByTask.get(taskId);
    if (cached !== undefined) return cached;
    const pathIds: string[] = [];
    const pathIndex = new Map<string, number>();
    let current: string | null = taskId;
    let tail: readonly string[] | null = [];
    while (current !== null) {
      const memoized = workAncestorsByTask.get(current);
      if (memoized !== undefined) {
        if (memoized === null) {
          tail = null;
        } else {
          const currentTask = metadataCache.get(current);
          tail =
            currentTask && isWorkRoot(currentTask.taskClass, currentTask.metadata?.parentTaskId ?? null, 1)
              ? [current, ...memoized]
              : memoized;
        }
        break;
      }
      if (pathIndex.has(current)) {
        tail = null;
        break;
      }
      pathIndex.set(current, pathIds.length);
      pathIds.push(current);
      const task = await load(current);
      if (!task) {
        tail = [];
        break;
      }
      current = task.metadata?.parentTaskId ?? null;
    }
    if (tail === null) {
      for (const id of pathIds) workAncestorsByTask.set(id, null);
      return null;
    }
    let acc = tail;
    for (let index = pathIds.length - 1; index >= 0; index -= 1) {
      const id = pathIds[index]!;
      workAncestorsByTask.set(id, acc);
      const task = metadataCache.get(id);
      if (task && isWorkRoot(task.taskClass, task.metadata?.parentTaskId ?? null, 1)) {
        acc = [id, ...acc];
      }
    }
    return workAncestorsByTask.get(taskId) ?? [];
  };
  const results: (readonly AuthorizationResource[])[] = [];
  for (const resource of resources) {
    if (resource.kind !== "entity" || !resource.entityRef.startsWith("task/")) {
      results.push([]);
      continue;
    }
    const targetId = resource.entityRef.slice("task/".length);
    const workIds = await resolveAncestors(targetId);
    results.push(
      workIds === null
        ? []
        : workIds.map((workId) => ({ kind: "entity" as const, repoId: resource.repoId, entityRef: `task/${workId}` })),
    );
  }
  return results;
}

type IdentityPersonEvaluation = Pick<AuthorizationPermissionDecision, "outcome" | "reasonCode"> & {
  readonly policyRef: string;
  readonly authority: string;
};

/**
 * One evaluation for every entry point: the acting person's Identity grants on one action and one
 * resource. Every caller evaluates its acting person, so center administration cannot substitute
 * for a missing or mismatched user session.
 *
 * A transport failure is not a policy decision and not an unclassified programming error: it means
 * the identity authority did not answer while this action was being authorized, so nothing was
 * applied. It is reported as `identity_unavailable` with its original cause, which is the same code
 * the read faces already use for a temporarily unreachable center.
 */
function onlineAuthorizationTransportFailure(error: unknown): never {
  if (!isAuthorizationTransportFailure(error)) throw error;
  throw authorizationUnavailableFailure(error, "authorizing this action");
}

export async function evaluateIdentityPerson(input: {
  readonly credential: NonNullable<RepoCellBinding["identityAuthorization"]>;
  readonly personId: string;
  readonly action: string;
  readonly resource: AuthorizationResource;
  readonly resourceAncestors?: readonly AuthorizationResource[];
  readonly policyRef?: string;
  readonly fetchPort?: typeof fetch;
}): Promise<IdentityPersonEvaluation> {
  try {
    const { session, center } = input.credential;
    const replicaPrincipal = input.credential.fleetReplicaPrincipal;
    if (
      session?.personId !== input.personId &&
      (replicaPrincipal?.personId !== input.personId || replicaPrincipal.expiresAt <= Date.now())
    ) {
      const provider = session?.provider;
      return {
        outcome: "denied",
        reasonCode: provider?.deniedReasonCode ?? "authentication_required",
        policyRef: provider?.policyRef ?? input.policyRef ?? "authorization-provider@1",
        authority: provider?.authority ?? "authorization-provider",
      };
    }
    const currentCenter = center ? await center() : undefined,
      provider = session?.provider ?? currentCenter?.provider;
    if (!provider)
      return {
        outcome: "denied",
        reasonCode: "authentication_required",
        policyRef: input.policyRef ?? "authorization-provider@1",
        authority: "authorization-provider",
      };
    const resourceAncestors = input.resourceAncestors ?? [],
      // The capability may have crossed a worker boundary or been built before the host installed
      // a fetch interceptor. Rebind evaluation to the current global fetch while keeping this
      // authority's CA and SNI, so diagnostics see the request without losing TLS trust.
      authority = session ?? currentCenter,
      decisionPort =
        input.fetchPort ?? (authority && provider.withFetchPort ? authorizationFetch(authority) : undefined),
      decisionProvider = decisionPort && provider.withFetchPort ? provider.withFetchPort(decisionPort) : provider,
      centerPort = input.fetchPort ?? (currentCenter ? authorizationFetch(currentCenter) : undefined),
      centerProvider = currentCenter
        ? centerPort && currentCenter.provider.withFetchPort
          ? currentCenter.provider.withFetchPort(centerPort)
          : currentCenter.provider
        : undefined;
    if (replicaPrincipal && !currentCenter)
      return {
        outcome: "denied",
        reasonCode: "authentication_required",
        policyRef: provider.policyRef,
        authority: provider.authority,
      };
    if (currentCenter && session) {
      const userToken = session.currentAccessToken ? await session.currentAccessToken() : session.accessToken,
        valid = await decisionProvider.validateUserAccessToken(userToken, input.personId);
      if (!valid)
        return {
          outcome: "denied",
          reasonCode: provider.deniedReasonCode,
          policyRef: decisionProvider.policyRef,
          authority: decisionProvider.authority,
        };
    }
    if (!currentCenter) {
      if (!session)
        return {
          outcome: "denied",
          reasonCode: "authentication_required",
          policyRef: provider.policyRef,
          authority: provider.authority,
        };
      const result = await decisionProvider.authorize({
        userAccessToken: session.currentAccessToken ? await session.currentAccessToken() : session.accessToken,
        action: input.action,
        resource: input.resource,
        resourceAncestors,
      });
      return { ...result, policyRef: decisionProvider.policyRef, authority: decisionProvider.authority };
    }
    const result = await centerProvider!.authorizePerson({
      adminAccessToken: currentCenter.accessToken,
      personId: input.personId,
      action: input.action,
      resource: input.resource,
      resourceAncestors,
    });
    return {
      ...result,
      policyRef: centerProvider!.policyRef,
      authority: centerProvider!.authority,
    };
  } catch (error) {
    throw onlineAuthorizationTransportFailure(error);
  }
}

async function evaluateOnlinePersonTargets(input: {
  readonly credential: NonNullable<ReturnType<typeof onlineAuthorizationCredential>>;
  readonly personId: string;
  readonly action: string;
  readonly targets: readonly {
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }[];
  readonly policyRef?: string;
  readonly fetchPort?: typeof fetch;
  readonly shortCircuit?: boolean;
}): Promise<
  readonly {
    readonly outcome: AuthorizationPermissionDecision["outcome"];
    readonly reasonCode: string;
    readonly policyRef: string;
    readonly authority: string;
  }[]
> {
  try {
    const { session, center } = input.credential;
    const replicaPrincipal = input.credential.fleetReplicaPrincipal;
    if (
      session?.personId !== input.personId &&
      (replicaPrincipal?.personId !== input.personId || replicaPrincipal.expiresAt <= Date.now())
    ) {
      const provider = session?.provider;
      return [
        {
          outcome: "denied",
          reasonCode: provider?.deniedReasonCode ?? "authentication_required",
          policyRef: provider?.policyRef ?? input.policyRef ?? "authorization-provider@1",
          authority: provider?.authority ?? "authorization-provider",
        },
      ];
    }
    const currentCenter = center ? await center() : undefined,
      provider = session?.provider ?? currentCenter?.provider;
    if (!provider)
      return [
        {
          outcome: "denied",
          reasonCode: "authentication_required",
          policyRef: input.policyRef ?? "authorization-provider@1",
          authority: "authorization-provider",
        },
      ];
    const authority = session ?? currentCenter,
      // The capability may have crossed a worker boundary or been built before the host installed
      // a fetch interceptor. Rebind evaluation to the current global fetch while keeping this
      // authority's CA and SNI, so diagnostics see the request without losing TLS trust.
      decisionPort =
        input.fetchPort ?? (authority && provider.withFetchPort ? authorizationFetch(authority) : undefined),
      decisionProvider = decisionPort && provider.withFetchPort ? provider.withFetchPort(decisionPort) : provider,
      centerPort = input.fetchPort ?? (currentCenter ? authorizationFetch(currentCenter) : undefined),
      centerProvider = currentCenter
        ? centerPort && currentCenter.provider.withFetchPort
          ? currentCenter.provider.withFetchPort(centerPort)
          : currentCenter.provider
        : undefined;
    if (replicaPrincipal && !currentCenter)
      return [
        {
          outcome: "denied",
          reasonCode: "authentication_required",
          policyRef: provider.policyRef,
          authority: provider.authority,
        },
      ];
    const userToken = session
      ? session.currentAccessToken
        ? await session.currentAccessToken()
        : session.accessToken
      : undefined;
    if (currentCenter && session) {
      const valid = await decisionProvider.validateUserAccessToken(userToken!, input.personId);
      if (!valid)
        return [
          {
            outcome: "denied",
            reasonCode: provider.deniedReasonCode,
            policyRef: decisionProvider.policyRef,
            authority: decisionProvider.authority,
          },
        ];
    }
    const normalizedTargets = input.targets.map((target) => ({
      resource: target.resource,
      resourceAncestors: target.resourceAncestors ?? [],
    }));
    if (!currentCenter) {
      if (!session)
        return [
          {
            outcome: "denied",
            reasonCode: "authentication_required",
            policyRef: provider.policyRef,
            authority: provider.authority,
          },
        ];
      if (normalizedTargets.length > 1 && decisionProvider.authorizeBatch) {
        const results = await decisionProvider.authorizeBatch({
          userAccessToken: userToken!,
          action: input.action,
          targets: normalizedTargets,
          shortCircuit: input.shortCircuit,
        });
        return results.map((result) => ({
          ...result,
          policyRef: decisionProvider.policyRef,
          authority: decisionProvider.authority,
        }));
      }
      const decisions = [];
      for (const target of normalizedTargets) {
        const result = await decisionProvider.authorize({
          userAccessToken: userToken!,
          action: input.action,
          resource: target.resource,
          resourceAncestors: target.resourceAncestors,
        });
        decisions.push({ ...result, policyRef: decisionProvider.policyRef, authority: decisionProvider.authority });
        if (input.shortCircuit && result.outcome === "denied") break;
      }
      return decisions;
    }
    if (normalizedTargets.length > 1 && centerProvider!.authorizePersonBatch) {
      const results = await centerProvider!.authorizePersonBatch({
        adminAccessToken: currentCenter.accessToken,
        personId: input.personId,
        action: input.action,
        targets: normalizedTargets,
        shortCircuit: input.shortCircuit,
      });
      return results.map((result) => ({
        ...result,
        policyRef: centerProvider!.policyRef,
        authority: centerProvider!.authority,
      }));
    }
    const decisions = [];
    for (const target of normalizedTargets) {
      const result = await centerProvider!.authorizePerson({
        adminAccessToken: currentCenter.accessToken,
        personId: input.personId,
        action: input.action,
        resource: target.resource,
        resourceAncestors: target.resourceAncestors,
      });
      decisions.push({ ...result, policyRef: centerProvider!.policyRef, authority: centerProvider!.authority });
      if (input.shortCircuit && result.outcome === "denied") break;
    }
    return decisions;
  } catch (error) {
    throw onlineAuthorizationTransportFailure(error);
  }
}

export function authorizeRepoCellAction(input: {
  readonly action: RepoTaskAction;
  readonly binding: RepoCellBinding;
  readonly actionId: string;
  readonly revision: number;
  readonly now: string;
  readonly targetOverride?: EntityRef;
}): AuthorizationDecision {
  const target = input.targetOverride ?? actionTarget(input.action),
    envelope = composeDurableActionEnvelope({
      actionId: input.actionId,
      kind: input.action.kind,
      target,
      actor: input.binding.actor,
      authorizationRef: authorizationRefForBinding(input.binding),
      idempotencyKey: typeof input.action.idempotencyKey === "string" ? input.action.idempotencyKey : input.actionId,
    }),
    decision = input.binding.authorizationDecision;
  return authorizeAction(envelope, {
    decision,
    evaluatedAtCut: `canonical:${input.revision}`,
  });
}

function buildOnlineAuthorizationDecision(
  action: ReturnType<typeof composeDurableActionEnvelope>,
  evaluatedAtCut: string,
  outcome: AuthorizationDecision["outcome"],
  reasonCode: string,
  resource?: AuthorizationResource,
  policyRef = "authorization-provider@1",
  authority = "authorization-provider",
  policyAction = action.kind,
): AuthorizationDecision {
  const groupId =
    actionDeclarations.find((declaration) => declaration.policyAction === policyAction)?.policyTier ??
    (baseEntityPolicyActions.includes(policyAction) || registeredArtifactActionPolicyActions().includes(policyAction)
      ? "contributor"
      : "admin");
  return Object.freeze({
    policyRef,
    actor: action.actor,
    subject: action.target,
    bindingsUsed: Object.freeze([{ authority, scope: policyAction }]),
    outcome,
    reasonCodes: Object.freeze([reasonCode]),
    nextActions: Object.freeze(
      outcome === "allowed"
        ? []
        : [
            resource
              ? `Request policy group ${groupId} on resource ${resourceName(resource)} from an access administrator; run ha bootstrap --operation grant --person-id ${action.actor.principal.personId} --group-id ${groupId} --resource ${resourceName(resource)} --operation-id <id>.`
              : "Sign in with the configured authorization provider and request an applicable policy group.",
          ],
    ),
    evaluatedAtCut,
  });
}

export function identityDecision(
  action: ReturnType<typeof composeDurableActionEnvelope>,
  evaluatedAtCut: string,
  outcome: AuthorizationDecision["outcome"],
  reasonCode: string,
  resource?: AuthorizationResource,
  policyRef = "authorization-provider@1",
  authority = "authorization-provider",
  policyAction = action.kind,
): AuthorizationDecision {
  return buildOnlineAuthorizationDecision(
    action,
    evaluatedAtCut,
    outcome,
    reasonCode,
    resource,
    policyRef,
    authority,
    policyAction,
  );
}

function authorizationRefForBinding(binding: RepoCellBinding): string {
  return (
    binding.identityAuthorization?.session?.provider?.policyRef ??
    binding.authorizationDecision?.policyRef ??
    "authorization-provider@1"
  );
}

function resourceName(resource: AuthorizationResource): string {
  return resource.kind === "fleet"
    ? "@fleet"
    : resource.kind === "repository"
      ? resource.repoId
      : `${resource.repoId}:${resource.entityRef}`;
}

export function bindVerifiedExecutorClaim(input: {
  readonly action: RepoTaskAction;
  readonly binding: RepoCellBinding;
  readonly projection: Pick<
    TaskProjection,
    "read" | "readRuntimeSession" | "readRuntimeDispatch" | "readDispatchLifecycle" | "currentLease" | "readDocument"
  > & {
    readonly readRuntimeDispatchById?: TaskProjection["readRuntimeDispatchById"];
  };
  readonly now: string;
  readonly executionDelegations?: readonly ExecutionDelegationRecord[];
}): { readonly action: RepoTaskAction; readonly binding: RepoCellBinding } {
  requireCurrentExecutionScope(input);
  if (!Object.hasOwn(input.action, "executor")) return { action: input.action, binding: input.binding };
  const { executor: raw, ...action } = input.action;
  if (raw === undefined || raw === null) return { action, binding: input.binding };
  if (!isExecutorDescriptorRecord(raw) || raw.kind !== "agent" || typeof raw.id !== "string")
    throw invalidExecutorBindingFor(input, raw, "Executor claims must identify one agent actor.");
  if (input.binding.executionPrincipal?.role === "session") {
    if (raw.id !== input.binding.actor.executor?.id || Object.keys(raw).some((key) => key !== "kind" && key !== "id"))
      throw invalidExecutorBindingFor(input, raw, "Executor claim differs from the authenticated RuntimeSession.");
    return { action, binding: input.binding };
  }
  if (!raw.id.startsWith("runtime-session:")) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(raw.id) ||
      Object.keys(raw).some((field) => field !== "kind" && field !== "id")
    )
      throw invalidExecutorBindingFor(input, raw, "Executor claims must use a valid agent id.");
    const claimedActor = {
        principal: input.binding.actor.principal,
        executor: { kind: "agent" as const, id: raw.id },
      },
      taskId = typeof action.taskId === "string" ? action.taskId : null,
      lease = taskId === null ? null : input.projection.currentLease(taskId, input.now),
      attributedByCliSession = input.binding.sessionEnvironment?.HARNESS_ACTOR?.trim() === `agent:${raw.id}`,
      submittedDeclaredExecutorWrite =
        (lease === null || lease.phase !== "held") &&
        taskId !== null &&
        (action.kind === "task-push" || (action.kind === "task-submit" && action.amend === true)) &&
        (() => {
          const snapshot = input.projection.read(taskId).snapshot;
          return currentSubmittedExecutions(snapshot).some(
            (candidate) =>
              isCurrentSubmittedWorkerWrite({
                action,
                taskId,
                executionId: candidate.executionId,
                role: "implementation",
                snapshot,
              }) && isSameExecution(candidate.actor, claimedActor),
          );
        })();
    if (
      !attributedByCliSession &&
      !submittedDeclaredExecutorWrite &&
      (lease === null || !isSameExecution(lease.actor, claimedActor))
    )
      throw invalidExecutorBindingFor(
        input,
        raw,
        "Executor claims must use runtime-session:<runtime-id> or match the held execution.",
      );
    return {
      action,
      binding: {
        ...input.binding,
        actor: claimedActor,
      },
    };
  }
  // Runtime identities are durable authority only when the action itself is durable. Reads may
  // reuse an already-running daemon but must not fail merely because no task binding is projected.
  if (
    !(durableActionKinds as readonly string[]).includes(input.action.kind) &&
    !isArtifactActionIngressKind(input.action.kind)
  )
    return { action, binding: input.binding };
  const match = /^runtime-session:([A-Za-z0-9][A-Za-z0-9._-]*)$/u.exec(raw.id);
  if (!match || Object.keys(raw).some((field) => field !== "kind" && field !== "id"))
    throw invalidExecutorBindingFor(input, raw, "Executor claims must use runtime-session:<runtime-id>.");
  const runtimeSessionId = match[1]!,
    session = input.projection.readRuntimeSession(runtimeSessionId),
    taskId = executorBindingTaskId(action),
    executionId = typeof action.executionId === "string" ? action.executionId : null;
  if (session === null)
    throw invalidExecutorBindingFor(
      input,
      raw,
      "The claimed RuntimeSession is not canonically bound to this Task action.",
    );
  const runtimeActor = {
    principal: input.binding.actor.principal,
    executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
  };
  // Review identity pins a submitted target, never ordinary write authority.
  if (action.kind === "decision-review") {
    const dispatch = input.projection.readRuntimeDispatch(runtimeSessionId),
      target = dispatch?.payload.reviewTarget;
    if (dispatch?.payload.role === "reviewer" && target?.kind === "decision" && target.decisionId === action.decisionId)
      return { action, binding: { ...input.binding, actor: runtimeActor } };
    throw invalidExecutorBindingFor(input, raw, "The reviewer is not dispatched to this Decision cut.");
  }
  if (action.kind === "task-review-execution" && taskId !== null && executionId !== null) {
    const target = input.projection
      .read(taskId)
      .snapshot.executions.find((candidate) => candidate.executionId === executionId && candidate.submission !== null);
    if (
      target &&
      session.taskBindings.some((candidate) => candidate.taskId === taskId && candidate.executionId === executionId)
    )
      return { action, binding: { ...input.binding, actor: runtimeActor } };
    throw invalidExecutorBindingFor(input, raw, "The reviewer is not bound to this submitted execution.");
  }
  const coordinatorChildControl =
      input.binding.executionPrincipal?.role === "coordinator" &&
      input.binding.executionPrincipal.taskId !== null &&
      (action.kind === "runtime-spawn" ||
        action.kind === "runtime-run" ||
        action.kind === "runtime-steer" ||
        action.kind === "runtime-cancel"),
    exactBinding = coordinatorChildControl
      ? session.taskBindings.find((candidate) => candidate.taskId === input.binding.executionPrincipal!.taskId)
      : taskId === null
        ? session.taskBindings.length === 1
          ? session.taskBindings[0]
          : undefined
        : session.taskBindings.find((candidate) => candidate.taskId === taskId),
    descendantBinding =
      exactBinding === undefined && taskId !== null && (action.kind === "doc-submit" || action.kind === "runtime-spawn")
        ? session.taskBindings.find((candidate) => {
            if (
              !taskIsDescendantOf(
                taskId,
                candidate.taskId,
                (current) => input.projection.read(current).snapshot.task?.metadata?.parentTaskId ?? null,
              )
            )
              return false;
            const candidateLease = input.projection.currentLease(candidate.taskId, input.now),
              candidateActor = {
                principal: input.binding.actor.principal,
                executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
              };
            return (
              candidateLease !== null &&
              candidateLease.phase === "held" &&
              isSameExecution(candidateLease.actor, candidateActor) &&
              stableStringify(candidateLease.source) === stableStringify(input.binding.source)
            );
          })
        : undefined,
    taskBinding = exactBinding ?? descendantBinding;
  if (!taskBinding) {
    // A DelegatedExecutionToken replaces exactly this one requirement — that the session itself is bound
    // to the target Task. Every other check still runs: the rewritten actor answers to the issuer's Policy
    // authority here, and the target Task's own lease rules apply downstream as if the issuer acted alone.
    const delegation = resolveDelegatedExecution(input, runtimeSessionId, action.kind);
    if (delegation.binding !== null) return { action, binding: delegation.binding };
    throw invalidExecutorBindingFor(
      input,
      raw,
      "The claimed RuntimeSession does not execute the target Task/Execution.",
      delegation.expectation ?? undefined,
    );
  }
  const lease = input.projection.currentLease(taskBinding.taskId, input.now),
    submittedCut =
      action.kind === "task-push" || action.kind === "task-submit"
        ? input.projection.read(taskBinding.taskId).snapshot
        : null,
    submittedWorkerWrite =
      submittedCut !== null &&
      isCurrentSubmittedWorkerWrite({
        action,
        taskId: taskBinding.taskId,
        executionId: taskBinding.executionId,
        role: input.binding.executionPrincipal?.role ?? "implementation",
        snapshot: submittedCut,
      }),
    submittedPush = action.kind === "task-push" && submittedWorkerWrite,
    submittedAmend =
      action.kind === "task-submit" &&
      action.amend === true &&
      action.taskId === taskBinding.taskId &&
      (action.executionId === undefined || action.executionId === taskBinding.executionId) &&
      submittedWorkerWrite,
    // Acquiring a lease is a lifecycle transition, not a write under a released lease.
    reacquiring = action.kind === "task-start" || action.kind === "task-contract-migrate";
  if (
    !(submittedPush || submittedAmend) &&
    (!lease ||
      (lease.phase !== "held" && !(reacquiring && (lease.phase === "released" || lease.phase === "orphaned"))) ||
      (executionId !== null && executionId !== lease.executionId && action.kind !== "task-start") ||
      !isSameExecution(lease.actor, runtimeActor) ||
      stableStringify(lease.source) !== stableStringify(input.binding.source))
  )
    throw invalidExecutorBindingFor(
      input,
      raw,
      "The claimed RuntimeSession has no matching canonical execution lease.",
    );
  return { action, binding: { ...input.binding, actor: runtimeActor } };
}

interface DelegatedExecutionResolution {
  readonly binding: RepoCellBinding | null;
  readonly expectation: string | null;
}

interface DelegationFailure {
  readonly token: DelegatedExecutionToken;
  readonly reasonCode: DelegatedExecutionTokenReasonCode;
}

/** Resolve only records from the center private store at the current writer turn. */
function resolveDelegatedExecution(
  input: Parameters<typeof bindVerifiedExecutorClaim>[0],
  runtimeSessionId: string,
  actionKind: string,
): DelegatedExecutionResolution {
  const candidates = (input.executionDelegations ?? [])
    .filter(
      (record) =>
        stableStringify(record.source) === stableStringify(input.binding.source) &&
        record.token.issuer.personId === input.binding.actor.principal.personId &&
        record.token.delegate.runtimeSessionId === runtimeSessionId,
    )
    .map((record) => record.token);
  if (candidates.length === 0)
    return { binding: null, expectation: delegationAbsenceExpectation(runtimeSessionId, actionKind) };
  let failure: DelegationFailure | null = null;
  for (const token of candidates) {
    const actor = {
        principal: { personId: token.issuer.personId },
        executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
      },
      verification = verifyDelegatedExecutionToken(token, actor, actionKind, input.now);
    if (verification.ok)
      return {
        binding: {
          ...input.binding,
          actor,
          delegatedExecutionToken: token,
        },
        expectation: null,
      };
    failure ??= { token, reasonCode: verification.reasonCode };
  }
  return { binding: null, expectation: delegationFailureExpectation(failure!, runtimeSessionId, actionKind) };
}

function delegationAbsenceExpectation(runtimeSessionId: string, actionKind: string): string {
  return (
    `No DelegatedExecutionToken is issued to RuntimeSession ${runtimeSessionId}; ask the issuing principal to ` +
    `run ha people delegate --runtime-session-id ${runtimeSessionId} --action ${actionKind} ` +
    `--expires-at <timestamp>, then retry from that session.`
  );
}

function delegationFailureExpectation(
  failure: DelegationFailure,
  runtimeSessionId: string,
  actionKind: string,
): string {
  const token = failure.token,
    named = `DelegatedExecutionToken ${token.tokenId} for RuntimeSession ${runtimeSessionId}`,
    reissue =
      `ask the issuer to run ha people delegate --runtime-session-id ${runtimeSessionId} --action ${actionKind} ` +
      `--expires-at <timestamp>, then retry`;
  switch (failure.reasonCode) {
    case "delegated_token_expired":
      return `${named} expired at ${token.expiresAt}; ${reissue}.`;
    case "delegated_token_revoked":
      return `${named} was revoked at ${token.revokedAt}; ${reissue}.`;
    case "delegated_token_action_forbidden":
      return (
        `DelegatedExecutionToken ${token.tokenId} does not allow ${actionKind}; ask issuer ` +
        `${token.issuer.personId} to include the Action in the delegated set, then retry.`
      );
    case "delegated_token_not_yet_valid":
      return `${named} is not valid before ${token.issuedAt}; retry after that time.`;
    default:
      return `${named} failed verification (${failure.reasonCode}); ${reissue}.`;
  }
}

function actionTarget(action: RepoTaskAction): EntityRef {
  if (typeof action.entityRef === "string" && parseEntityRef(action.entityRef) !== null)
    return action.entityRef as EntityRef;
  const candidates = [
    ["task", action.taskId],
    ["decision", action.decisionId],
    ["fact", action.factId],
    ["todo", action.todoId],
    ["execution", action.executionId],
    ["schedule", action.scheduleId],
    ["agent", action.agentId],
    ["squad", action.squadId],
  ] as const;
  for (const [kind, id] of candidates) {
    if (typeof id !== "string") continue;
    const ref = `${kind}/${id}`;
    if (parseEntityRef(ref) !== null) return ref as EntityRef;
  }
  return repositoryTarget;
}

function invalidExecutorBindingFor(
  input: Parameters<typeof bindVerifiedExecutorClaim>[0],
  raw: unknown,
  message: string,
  delegationExpectation?: string,
): Error & { readonly code: "executor_binding_invalid" } {
  const taskId = executorBindingTaskId(input.action),
    requestedExecutionId = typeof input.action.executionId === "string" ? input.action.executionId : null,
    lease = taskId === null ? null : input.projection.currentLease(taskId, input.now),
    executionId = requestedExecutionId ?? lease?.executionId ?? null,
    actual =
      isExecutorDescriptorRecord(raw) && raw.kind === "agent" && typeof raw.id === "string"
        ? `agent:${raw.id}`
        : "malformed executor descriptor",
    expected = lease?.actor.executor ? `agent:${lease.actor.executor.id}` : null,
    retry = executorRetryCommand(input.action, taskId, executionId),
    runtimeSessionId =
      isExecutorDescriptorRecord(raw) &&
      raw.kind === "agent" &&
      typeof raw.id === "string" &&
      raw.id.startsWith("runtime-session:")
        ? raw.id.slice("runtime-session:".length)
        : null,
    runtimeSession = runtimeSessionId === null ? null : input.projection.readRuntimeSession(runtimeSessionId),
    canonicalTaskId =
      taskId === null || runtimeSession === null
        ? null
        : (runtimeSession.taskBindings.find((candidate) => {
            if (candidate.taskId === taskId) return false;
            const packagePath = input.projection.read(candidate.taskId).packagePath;
            return packagePath !== null && path.posix.basename(packagePath) === taskId;
          })?.taskId ?? null),
    reviewerRedispatch =
      input.action.kind === "task-review-execution" &&
      taskId !== null &&
      isExecutorDescriptorRecord(raw) &&
      raw.kind === "agent" &&
      typeof raw.id === "string" &&
      raw.id.startsWith("runtime-session:"),
    wrongExecution =
      !reviewerRedispatch &&
      requestedExecutionId !== null &&
      lease !== null &&
      requestedExecutionId !== lease.executionId,
    missingRequestedBinding =
      taskId !== null &&
      runtimeSession !== null &&
      !runtimeSession.taskBindings.some((candidate) => candidate.taskId === taskId),
    sameExecutor =
      lease?.actor.executor !== null &&
      runtimeSessionId !== null &&
      lease?.actor.executor?.kind === "agent" &&
      lease.actor.executor.id === `runtime-session:${runtimeSessionId}`,
    principalMismatch = sameExecutor && lease.actor.principal.personId !== input.binding.actor.principal.personId,
    sourceMismatch =
      sameExecutor && !principalMismatch && stableStringify(lease.source) !== stableStringify(input.binding.source),
    // Identity and write source already answer to the lease holder, so the only unmet requirement is
    // the phase; the expectation must name that phase (and, past submit, the frozen cut), never echo
    // the claimant's own executor id back as the missing party.
    leaseTargetTaskId =
      taskId ??
      (runtimeSession !== null && runtimeSession.taskBindings.length === 1
        ? runtimeSession.taskBindings[0]!.taskId
        : null),
    claimantLease = leaseTargetTaskId === null ? null : input.projection.currentLease(leaseTargetTaskId, input.now),
    claimantHoldsLeaseIdentity =
      claimantLease !== null &&
      claimantLease.phase !== "held" &&
      runtimeSessionId !== null &&
      isSameExecution(claimantLease.actor, {
        principal: input.binding.actor.principal,
        executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
      }) &&
      stableStringify(claimantLease.source) === stableStringify(input.binding.source),
    claimantTaskStatus =
      claimantHoldsLeaseIdentity && leaseTargetTaskId !== null
        ? (input.projection.read(leaseTargetTaskId).snapshot.task?.status ?? null)
        : null,
    expectation = canonicalTaskId
      ? `The supplied taskId matches the bound package basename; use canonical taskId ${canonicalTaskId}, then retry ` +
        executorRetryCommand(input.action, canonicalTaskId, executionId)
      : reviewerRedispatch
        ? `Expected a reviewer RuntimeSession bound to execution ${executionId ?? "<execution-id>"}; run ` +
          `ha task dispatch-review ${taskId} --agent <reviewer-agent-id>, then retry ${retry}`
        : wrongExecution
          ? `Expected executionId ${lease!.executionId} from the current lease; received executionId ${requestedExecutionId}`
          : delegationExpectation
            ? delegationExpectation
            : missingRequestedBinding
              ? `Expected the claimed RuntimeSession to have canonical Task/Execution binding ` +
                `${taskId}/${executionId ?? "<execution-id>"}; retry ${retry} from that bound session`
              : principalMismatch
                ? `Expected principal ${lease.actor.principal.personId} from the held execution lease; received ` +
                  `principal ${input.binding.actor.principal.personId}`
                : sourceMismatch
                  ? `Expected write source ${stableStringify(lease.source)} from the held execution lease; received ` +
                    `write source ${stableStringify(input.binding.source)}`
                  : claimantHoldsLeaseIdentity
                    ? claimantTaskStatus === "submitted" || claimantTaskStatus === "in_review"
                      ? `Expected a held execution lease, but task ${leaseTargetTaskId} already left implementation: the ` +
                        `round was submitted and its cut is frozen — worker writes happen BEFORE ha task submit; if ` +
                        `artifacts must still land, a changes_requested review verdict returns the cut for rework`
                      : `Expected a held execution lease, but the lease on task ${leaseTargetTaskId} is ` +
                        `${claimantLease!.phase}; reacquire it with ha task start ${leaseTargetTaskId}, then retry ${retry}`
                    : expected
                      ? `Expected ${expected} from the held execution lease; run from that executor, then retry ${retry}`
                      : "Expected a task-bound executor with a matching held execution lease; run ha task start " +
                        `${taskId ?? "<task-id>"}, then retry ${retry}`,
    diagnostic: ReceiptDiagnostic = {
      kind: "validation",
      entity: [taskId ? `task ${taskId}` : "repository", executionId ? `execution ${executionId}` : ""]
        .filter(Boolean)
        .join(" "),
      field: canonicalTaskId
        ? "taskId"
        : wrongExecution
          ? "executionId"
          : principalMismatch
            ? "principal"
            : sourceMismatch
              ? "source"
              : "executor",
      actual: canonicalTaskId
        ? taskId!
        : wrongExecution
          ? requestedExecutionId!
          : principalMismatch
            ? input.binding.actor.principal.personId
            : sourceMismatch
              ? stableStringify(input.binding.source)
              : actual,
      expectation,
    };
  return Object.assign(new Error(message), { code: "executor_binding_invalid" as const, diagnostic });
}

function executorBindingTaskId(action: RepoTaskAction): string | null {
  if (action.kind === "task-create" && typeof action.parentTaskId === "string") return action.parentTaskId;
  return typeof action.taskId === "string" ? action.taskId : null;
}

function executorRetryCommand(action: RepoTaskAction, taskId: string | null, executionId: string | null): string {
  const task = taskId ?? "<task-id>",
    execution = executionId ?? "<execution-id>";
  switch (action.kind) {
    case "task-submit":
      return `ha task submit ${task} --execution-id ${execution}`;
    case "task-progress-append":
      return `ha task progress append ${task} --text <progress-text>`;
    case "fact-record":
      return `ha fact record ${task} --statement <observation> --source <source>`;
    case "task-artifact-add":
      return `ha task artifact add ${task} --source <path> --destination artifacts/<name>`;
    case "doc-submit":
      return `ha doc sync --submit --task ${task}`;
    default:
      return `the ha ${action.kind.replaceAll("-", " ")} command`;
  }
}

function isExecutorDescriptorRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function withAuthorizationDecision(
  receipt: WriteReceiptDraft,
  authorizationDecision: AuthorizationDecision,
  unmetCriteria: readonly EntityActionUnmetCriterionV1[] = receipt.unmetCriteria ?? [],
  explanation: string | undefined = receipt.rejectionExplanation ?? undefined,
): WriteReceipt {
  const summary = (receipt as WriteReceipt & Readonly<{ readonly summary?: unknown }>).summary,
    summaryExplanation = typeof summary === "string" && summary.trim() ? summary : undefined,
    // This is the last write for a durable receipt, and callers supply explanations they derived
    // themselves — an executor-claim failure forwards the thrown message. Scrub here so a caller
    // handing over unfiltered text cannot bypass the outbound rule.
    rejectionExplanation = explanation === undefined ? undefined : scrubSecretText(explanation);
  return {
    acceptance: null,
    projection: { state: "pending", cut: null },
    worktree: { state: "pending", cut: null },
    replica: { state: "not_configured", cut: null },
    ...receipt,
    status: receipt.outcome === "no_changes" ? "settled_no_write" : "unknown",
    authorizationDecision,
    unmetCriteria,
    rejectionExplanation:
      receipt.outcome === "op_rejected" || receipt.outcome === "indeterminate"
        ? (rejectionExplanation ??
          summaryExplanation ??
          `Action rejected after ${authorizationDecision.policyRef} qualification.`)
        : null,
    nextActions: Object.freeze([...new Set([...(receipt.nextActions ?? []), ...authorizationDecision.nextActions])]),
  };
}

/** The same declared Action and resource hierarchy authorize queued and host-local repository effects. */
export async function authorizeRepoActionBinding(
  input: Parameters<typeof evaluateRepoCellAction>[0],
): Promise<RepoCellBinding> {
  const { authorizationDecision: _previousDecision, ...binding } = input.binding,
    authorizationDecision = await evaluateRepoCellAction({ ...input, binding });
  if (authorizationDecision.outcome === "denied")
    throw cellCodedError(
      "authorization_denied",
      authorizationDecision.nextActions.join(" ") || `${input.action.kind} requires repository write authority.`,
    );
  return { ...binding, authorizationDecision };
}

/** Re-authorize runtime continuations at their current queued repository cut. */
export async function authorizeRuntimeRepoAction(
  input: Parameters<typeof evaluateRepoCellAction>[0] & {
    readonly projection: import("@harness-anything/kernel").TaskProjectionQueries;
  },
): Promise<RepoCellBinding> {
  return authorizeRepoActionBinding(input);
}
