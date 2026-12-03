import path from "node:path";
import {
  entitySlug,
  localDeclarationMatchesSharedValue,
  resolveHarnessLayout,
  type SettingsV1,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";
import { readBundledAgentDeclaration } from "@harness-anything/preset";
import type { RuntimeInstanceSummary } from "./agent-runtime-instances.ts";
import { readProjectedAgentDeclaration } from "./agent-declaration-resolution.ts";
import { applyFleetMirrorCut, locateFleetMirrorView } from "./fleet-edge-mirror.ts";
import { readFleetRepositoryMetadataClient } from "./fleet-edge-write.ts";
import { waitForFleetReplicaSequence } from "./fleet/replica-sync.ts";
import { readLocalAgentRecord } from "./local-agent-store.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { requiredCellText } from "./repo-cell-settlement.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import { reviewDispatchGroupSettled } from "./review-dispatch-state.ts";
import { applyLocalAgentBinding } from "./runtime-spawn-agent.ts";
import type { RuntimeAgent } from "./runtime-spawn-types.ts";
import {
  buildDecisionReviewDispatchPayload,
  decisionReviewAlreadyDispatchedReceipt,
  decisionReviewAlreadyRecorded,
  decisionReviewDispatchKey,
  readDecisionReviewCut,
  rejectOtherDecisionReviewInFlight,
  reviewAttemptKey,
  reviewDispatchIds,
} from "./task-review-dispatch.ts";
import { transitionDocumentReadinessContract } from "./transition-document-access.ts";

/**
 * The mirrored task contract carries the plan's readiness contract in its descriptor; packages
 * materialized before descriptors carried it resolve through the bundled catalog their
 * templateRef names. An unresolvable contract fails closed here.
 */
export function mirroredPlanContract(
  contractBody: string | null,
  taskId: string,
  createError: (code: string, message: string) => Error,
) {
  let contractJson: unknown;
  try {
    if (contractBody === null) throw new Error("task contract unavailable");
    contractJson = JSON.parse(contractBody);
  } catch {
    throw createError(
      "runtime_task_package_unavailable",
      `Task ${taskId} has no readable mirrored task contract; run ha daemon fleet edge sync, then retry.`,
    );
  }
  const descriptor =
      contractJson && typeof contractJson === "object" && !Array.isArray(contractJson)
        ? (contractJson as { readonly documents?: unknown }).documents
        : undefined,
    planDescriptor = Array.isArray(descriptor)
      ? descriptor.find(
          (row): row is { readonly slot: string; readonly path: string } =>
            !!row &&
            typeof row === "object" &&
            (row as { readonly slot?: unknown }).slot === "task.plan" &&
            typeof (row as { readonly path?: unknown }).path === "string",
        )
      : undefined,
    contract = planDescriptor
      ? transitionDocumentReadinessContract({ contract: contractJson, descriptor: planDescriptor })
      : null;
  if (contract === null)
    throw createError(
      "runtime_task_package_unavailable",
      `Task ${taskId} plan scaffold is not resolvable from the mirrored package; run ha daemon fleet edge sync, then retry.`,
    );
  return { planContract: contract };
}

export function resolveReviewPublicationInstanceCandidates(input: {
  readonly implementationInstanceId: unknown;
  readonly selectedInstanceId: string | undefined;
  readonly intentInstanceId: string | undefined;
  readonly preferredInstanceId: string | undefined;
  readonly agentId: string | undefined;
  readonly readSettings: () => SettingsV1;
  readonly findAgent: (agentId: string) => RuntimeAgent | undefined;
  readonly localInstances: readonly RuntimeInstanceSummary[];
}): readonly string[] {
  const declaration = input.agentId ? input.findAgent(input.agentId) : undefined,
    agent = declaration ? applyLocalAgentBinding({ readSettings: input.readSettings }, declaration) : undefined;
  const localIds = new Set(input.localInstances.map((instance) => instance.instanceId));
  const enabledLocal = input.localInstances.filter((instance) => instance.enabled);
  const configuredLocal = enabledLocal.filter((instance) => instance.hostingCredentialState === "configured");
  const candidates = [
    typeof input.implementationInstanceId === "string" ? input.implementationInstanceId : undefined,
    input.selectedInstanceId,
    input.intentInstanceId,
    input.preferredInstanceId,
    agent?.instance,
    ...(agent?.preferredInstances ?? []),
    ...configuredLocal.map((instance) => instance.instanceId),
    ...enabledLocal.map((instance) => instance.instanceId),
  ];
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of candidates) {
    if (typeof id !== "string" || !id || seen.has(id) || !localIds.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

export interface FleetEdgeMirrorAgentTarget {
  readonly viewRoot: string;
  readonly repoId: string;
  readonly workspaceRoot: string;
  readonly nodeId: string;
}

/**
 * An edge holds no ledger of its own: the agents installed at the center reach it as the documents of its
 * mirrored view, under the same bundled layer every node ships.
 */
export function findMirroredAgentDeclaration(
  request: FleetEdgeMirrorAgentTarget,
  agentId: string,
  verticalId?: string,
): RuntimeAgent | undefined {
  const logical = `agents/${agentId}.json`;
  if (
    entitySlug(agentId) &&
    locateFleetMirrorView(request.viewRoot, request.repoId, request.nodeId, { entryPaths: [logical] })?.entries.has(
      logical,
    )
  )
    return readProjectedAgentDeclaration(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readAuthoredDocumentBytes(resolveHarnessLayout(request.workspaceRoot).authoredRoot, logical),
        ),
      ),
    );
  if (!verticalId) return undefined;
  return readBundledAgentDeclaration(agentId, verticalId, request.workspaceRoot) ?? undefined;
}

export function resolveMirroredAgentDeclaration(
  request: FleetEdgeMirrorAgentTarget,
  agentId: string,
  userRoot: string,
  createError: (code: string, message: string) => Error,
  verticalId?: string,
): RuntimeAgent {
  const localRecord = readLocalAgentRecord(userRoot, request.repoId, agentId),
    shared = findMirroredAgentDeclaration(request, agentId);
  if (
    localRecord &&
    shared &&
    !localDeclarationMatchesSharedValue(localRecord.declaration, shared, localRecord.pendingTransfer)
  )
    throw createError("agent_scope_conflict", `Agent ${agentId} exists in both local and shared scope.`);
  if (shared) return shared;
  if (localRecord) return localRecord.declaration;
  const declaration = verticalId ? readBundledAgentDeclaration(agentId, verticalId, request.workspaceRoot) : null;
  if (declaration) return declaration;
  throw createError(
    "agent_not_found",
    `${agentId} is neither in this node's mirrored view nor a bundled agent; ` +
      "run ha daemon fleet edge sync, then retry.",
  );
}

export async function runEdgeDecisionDispatchReview(input: {
  readonly action: JsonObject;
  readonly request: {
    readonly viewRoot: string;
    readonly repoId: string;
    readonly nodeId: string;
    readonly workspaceRoot: string;
  };
  readonly writePeer: Parameters<typeof readFleetRepositoryMetadataClient>[0];
  readonly centerWriteWaitMs: number;
  readonly executionCredential?: string;
  readonly connectionSignal?: AbortSignal;
  readonly pullRuntimeReplica: () => Promise<unknown>;
  readonly readSettings: () => SettingsV1;
  readonly resolveReviewer: (agentId: string, verticalId: string) => RuntimeAgent;
  readonly readProjection: <T>(read: (projection: TaskProjectionQueries) => T) => Promise<T>;
  readonly launchSession: (
    payload: JsonObject,
    options: { readonly trustedDecisionReview: true },
  ) => Promise<JsonObject>;
}): Promise<JsonObject> {
  const decisionId = requiredCellText(input.action.decisionId, "decisionId");
  const metadata = await readFleetRepositoryMetadataClient({
    ...input.writePeer,
    ...(input.connectionSignal ? { signal: input.connectionSignal } : {}),
    ...(input.executionCredential ? { executionCredential: input.executionCredential } : {}),
    actionKind: "decision-dispatch-review",
  });
  if (!metadata.actionAllowed)
    throw cellCodedError("authorization_denied", "Decision dispatch review permission is required.");
  await input.pullRuntimeReplica();
  if (typeof metadata.replicationSequence === "number" && metadata.replicationSequence > 0) {
    const timeoutSignal = AbortSignal.timeout(input.centerWriteWaitMs),
      waitSignal = input.connectionSignal ? AbortSignal.any([timeoutSignal, input.connectionSignal]) : timeoutSignal;
    await waitForFleetReplicaSequence(
      { viewRoot: input.request.viewRoot, repoId: input.request.repoId, nodeId: input.request.nodeId },
      metadata.replicationSequence,
      waitSignal,
    );
  }
  const plan = await input.readProjection((projection) => {
    const cut = readDecisionReviewCut(projection, decisionId, input.action.expectedDigest),
      baseKey = decisionReviewDispatchKey(cut.decisionId, cut.digest),
      revision = projection.readCut().watermark;
    rejectOtherDecisionReviewInFlight(projection, cut.decisionId, cut.digest, cut.current.reviews);
    let index = 0,
      key = reviewAttemptKey(baseKey, index),
      ids = reviewDispatchIds(input.request.repoId, key),
      existing = projection.readRuntimeDispatchByDispatchKey(key)?.event ?? null;
    while (
      existing !== null &&
      reviewDispatchGroupSettled({ projection }, existing.payload) &&
      !decisionReviewAlreadyRecorded(cut.current.reviews, cut.digest, ids.runtimeSessionId)
    ) {
      index += 1;
      key = reviewAttemptKey(baseKey, index);
      ids = reviewDispatchIds(input.request.repoId, key);
      existing = projection.readRuntimeDispatchByDispatchKey(key)?.event ?? null;
    }
    if (existing !== null)
      return {
        kind: "already_dispatched" as const,
        receipt: decisionReviewAlreadyDispatchedReceipt({
          decisionId: cut.decisionId,
          digest: cut.digest,
          revision,
          ids,
          existing,
          requestedAgentId: input.action.agentId,
        }),
      };
    const settings = input.readSettings(),
      reviewerId =
        typeof input.action.agentId === "string" && input.action.agentId.length > 0
          ? input.action.agentId
          : (settings.roles?.defaultReviewer ?? "closeout-reviewer");
    let resolvedId: string;
    try {
      resolvedId = input.resolveReviewer(reviewerId, settings.defaultVertical).id;
    } catch (error) {
      if ((error as { readonly code?: unknown } | null)?.code === "agent_not_found")
        throw cellCodedError("review_dispatch_failed", `Reviewer ${reviewerId} is not bundled or installed.`);
      throw error;
    }
    return {
      kind: "dispatch" as const,
      decisionId: cut.decisionId,
      path: cut.path,
      digest: cut.digest,
      revision,
      ids,
      dispatchKey: key,
      agentId: resolvedId,
      reviews: cut.current.reviews,
    };
  });
  if (plan.kind === "already_dispatched") return plan.receipt as unknown as JsonObject;
  const materialized = applyFleetMirrorCut(
    input.request.viewRoot,
    input.request.repoId,
    input.request.workspaceRoot,
    "pull",
    {
      viewId: input.request.nodeId,
      request: { paths: [plan.path] },
    },
  );
  if (materialized.outcome === "pull_blocked")
    throw cellCodedError(
      "pull_blocked",
      "The runtime workspace cannot materialize the canonical cut because local changes conflict.",
    );
  const decisionDir = path.dirname(
      path.join(resolveHarnessLayout(input.request.workspaceRoot).authoredRoot, ...plan.path.split("/")),
    ),
    relativeDir = path.relative(input.request.workspaceRoot, decisionDir).replaceAll(path.sep, "/"),
    cwd: JsonObject =
      relativeDir && !relativeDir.startsWith("..") && !path.isAbsolute(relativeDir)
        ? { scope: "repo-relative", path: relativeDir }
        : { scope: "repo-root" },
    payload = buildDecisionReviewDispatchPayload({
      agentId: plan.agentId,
      decisionId: plan.decisionId,
      digest: plan.digest,
      dispatchId: plan.ids.dispatchId,
      dispatchKey: plan.dispatchKey,
      cwd,
      action: input.action,
      reviews: plan.reviews,
    }),
    spawned = await input.launchSession(payload, { trustedDecisionReview: true }),
    dispatched = await input.readProjection(
      (projection) => projection.readRuntimeDispatchByDispatchKey(plan.dispatchKey)?.event,
    ),
    dispatchOpId = typeof spawned.opId === "string" ? spawned.opId : plan.ids.dispatchOpId,
    instanceId =
      dispatched?.payload.instanceId ??
      (typeof (spawned.runtimeSelection as { readonly instanceId?: unknown } | undefined)?.instanceId === "string"
        ? (spawned.runtimeSelection as { readonly instanceId: string }).instanceId
        : undefined);
  return {
    outcome: "applied",
    opId: dispatchOpId,
    revision: typeof spawned.revision === "number" ? spawned.revision : plan.revision,
    ...(spawned.proof ? { proof: spawned.proof } : {}),
    summary: `Dispatched Decision ${plan.decisionId} review ${plan.ids.dispatchId} for ${plan.digest}.`,
    dispatches: [
      {
        decisionId: plan.decisionId,
        digest: plan.digest,
        ...plan.ids,
        dispatchOpId,
        agentId: plan.agentId,
        ...(instanceId === undefined ? {} : { instanceId }),
        outcome: "dispatched",
      },
    ],
  };
}
