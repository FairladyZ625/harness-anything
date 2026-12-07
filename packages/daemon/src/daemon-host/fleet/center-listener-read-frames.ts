import { validDispatchLifecycleQuery } from "../runtime-dispatch-admission.ts";
import { previousDispatchLifecycleReadResult } from "../protocol/json-rpc-dispatch-support.ts";
import { parseDaemonRpcParams, validateTaskDispatchesPayload } from "../protocol/daemon-protocol-rpc-validation.ts";
import {
  actionForDaemonMethod,
  commandDescriptorForAction,
  makeDaemonCommandReceipt,
} from "../protocol/daemon-protocol.contract.ts";
import { parseDaemonActionResult } from "../protocol/daemon-result-validation.ts";
import {
  cursorSecretBytesOrNull,
  finalizeFleetTokenUsageDetailResult,
  fleetTokenUsageDetailCursorKey,
  unwrapFleetTokenUsageDetailCursor,
} from "@harness-anything/application/internal/queries/token-usage-detail-read.ts";
import { runtimeErrorCode, runtimeErrorMessage } from "../../runtime-engine/runtime-spawn-errors.ts";
import { readFleetCenterGitMetadata } from "../fleet-edge-git-preflight.ts";
import { assertFleetDeliveryHolder, type FleetDeliveryTask } from "../fleet-task-delivery.ts";
import path from "node:path";
import { readCenterRepointLineage } from "./center-listener-repoint.ts";
import { readKnownSwitchoverCenters } from "./center-switchover-transport.ts";
import { resolveTaskReadTargetFromMethod } from "../host-action-authorization.ts";
import { handleFleetBlobGetFrame } from "./blob-fetch.ts";
import { immediate, mid } from "./center-transport.ts";
import { FleetFault, type Delivery, type FleetCenterOptions, type SessionWindow } from "./center-types.ts";
import { FLEET_SESSION_CAPABILITY, type FleetFrameV1 } from "./command-protocol.ts";
import type { FleetOverviewResult } from "./fleet-overview-read.ts";
import { fleetBusinessOperationalReadMethods } from "./command-protocol.ts";

type NodeContext = { readonly nodeId: string; readonly repoId: string; readonly accessToken?: string };
type Principals = ReturnType<typeof import("./center-listener-relocation.ts").createCenterNodePrincipals>;

const FLEET_BUSINESS_READ_METHODS = new Set<string>(fleetBusinessOperationalReadMethods);
const FLEET_READ_FAULT_CODES = new Set<string>([
  "cursor_secret_unconfigured",
  "entity_not_found",
  "execution_scope_mismatch",
  "human_confirmation_required",
  "ingress_binding_forbidden",
  "invalid_command",
  "invalid_cursor",
  "invalid_field",
  "invalid_request",
  "runtime_session_not_found",
  "unsupported_command",
]);
const FLEET_TASK_READ_DENIAL_CODES = new Set<string>([
  "authentication_required",
  "authorization_denied",
  "execution_scope_mismatch",
  "human_confirmation_required",
  "ingress_binding_forbidden",
  "repo_mode_read_only",
]);

export async function handleCenterReadFrame(
  input: {
    readonly options: FleetCenterOptions;
    readonly nodeContext: (nodeId: string, repoId: string, accessToken?: string) => Promise<NodeContext>;
    readonly replicaAdmission: Principals["replicaAdmission"];
    readonly repoAdmission: Principals["repoAdmission"];
    readonly readerAuth: Principals["readerAuth"];
    readonly writerAuth: Principals["writerAuth"];
    readonly observedRunCenterWriter: (
      repoId: string,
      action: Parameters<FleetCenterOptions["host"]["run"]>[1],
      auth: Parameters<FleetCenterOptions["host"]["run"]>[2],
    ) => ReturnType<FleetCenterOptions["host"]["run"]>;
    readonly repoRoot: (repoId: string) => string;
    readonly retentionWindowCommits: number;
    readonly replicationHead: (repoId: string) => number;
    readonly ownedEpochFor: (repoId: string) => { readonly epoch: number; readonly holderId: string };
    readonly assertWriterEpoch: (repoId: string, epoch: number, holderId: string) => void;
    readonly shouldVerifyDeliveryHolder: (
      actionAllowed: boolean | null,
      frame: Extract<FleetFrameV1, { schema: "fleet.repo.metadata.get/v1" }>,
    ) => boolean;
    readonly resolveRequestReceipt: (repoId: string, requestOpId: string) => string;
    readonly reserveDocShowBudget: (
      nodeId: string,
      repoId: string,
      sessionId: string,
    ) => { readonly release: () => void };
    readonly versionWarnings: ReadonlyMap<string, string>;
    readonly markDaemonOperationPhase: (phase: string) => void;
    readonly isReadAuthorizationFault: (code: string | null) => code is string;
    readonly deliverWithReservation: (
      frame: FleetFrameV1,
      reservation: { readonly release: () => void } | null,
    ) => Delivery;
    readonly requestSignal: AbortSignal;
  },
  nodeId: string,
  frame: FleetFrameV1,
  window: SessionWindow,
): Promise<Delivery | null> {
  const {
    options,
    nodeContext,
    replicaAdmission,
    repoAdmission,
    readerAuth,
    writerAuth,
    observedRunCenterWriter,
    repoRoot,
    retentionWindowCommits,
    replicationHead,
    ownedEpochFor,
    assertWriterEpoch,
    reserveDocShowBudget,
    versionWarnings,
    markDaemonOperationPhase,
    isReadAuthorizationFault,
    deliverWithReservation,
    requestSignal,
  } = input;

  if (frame.schema === "fleet.repo.metadata.get/v1") {
    const a = await nodeContext(nodeId, frame.repoId, frame.accessToken),
      replicaReadAdmission = frame.actionKind === "repository-read",
      // Machine tokens are accepted only through node-bound replica admission for this read action.
      principal = replicaReadAdmission ? await replicaAdmission(a) : await readerAuth(a),
      baseLedgerSha = options.host.replica(a.repoId).ledgerCut(),
      actionAllowed =
        frame.actionKind === undefined
          ? null
          : replicaReadAdmission
            ? true
            : (
                await options.host.authorize(
                  a.repoId,
                  frame.actionKind,
                  {
                    ...principal,
                    ...(frame.executionCredential ? { executionCredential: frame.executionCredential } : {}),
                  },
                  frame.taskId ? { taskId: frame.taskId } : undefined,
                )
              ).outcome === "allowed";
    if (input.shouldVerifyDeliveryHolder(actionAllowed, frame)) {
      const submitAuth = await writerAuth(a, frame.accessToken, frame.executionCredential, requestSignal),
        shown = await observedRunCenterWriter(a.repoId, { kind: "task-show", taskId: frame.taskId }, submitAuth);
      if (shown.outcome !== "applied" || typeof shown.evidence !== "string")
        throw new FleetFault("task_read_failed", "Cannot read the delivery task at the center.");
      const snapshot = JSON.parse(shown.evidence) as FleetDeliveryTask;
      try {
        assertFleetDeliveryHolder(snapshot, {
          nodeId,
          personId: principal.oidcPrincipal!.personId,
          ...(frame.executionId !== null ? { executionId: frame.executionId } : {}),
        });
      } catch (error) {
        throw new FleetFault("lease_holder_mismatch", runtimeErrorMessage(error));
      }
    }
    if (!baseLedgerSha) throw new FleetFault("projection_pending", "Current ledger cut is unavailable.", true);
    if (frame.resumePosition && !replicaReadAdmission)
      throw new FleetFault("authorization_denied", "Lineage preflight requires repository-read admission.");
    const centerGit = frame.includeGitMetadata
      ? await readFleetCenterGitMetadata(
          options.host.status().repos.find((repo) => repo.repoId === a.repoId)?.rootDir ?? "",
        )
      : { originUrl: null, originAddress: null, originPushUrls: [], defaultBranch: null, defaultBranchCommit: null };
    const owned = ownedEpochFor(a.repoId),
      switchoverUserRoot =
        options.relocationRoot ??
        (options.writerEpochStateRoot
          ? path.dirname(options.writerEpochStateRoot)
          : path.basename(options.stateRoot) === "fleet"
            ? path.dirname(options.stateRoot)
            : undefined),
      knownCenters = switchoverUserRoot
        ? readKnownSwitchoverCenters({
            userRoot: switchoverUserRoot,
            repoId: a.repoId,
            daemonId: options.host.status().daemonId,
            centerCertPem: options.cert,
          })
        : [],
      lineage = await readCenterRepointLineage({
        rootDir: repoRoot(a.repoId),
        repoId: a.repoId,
        storage: options.storage?.[a.repoId],
        position: frame.resumePosition,
        retentionWindowCommits,
        ownedEpoch: owned,
        assertWriterEpoch,
      });
    return immediate({
      schema: "fleet.repo.metadata.result/v1",
      personId: principal.fleetReplicaPrincipal?.personId ?? principal.oidcPrincipal!.personId,
      actionAllowed,
      messageId: mid(frame.messageId, "metadata"),
      inReplyTo: frame.messageId,
      repoId: a.repoId,
      baseLedgerSha,
      writerEpoch: owned.epoch,
      replicationSequence: lineage?.replicationSequence ?? replicationHead(a.repoId),
      originUrl: centerGit.originUrl,
      ...(centerGit.originAddress === undefined ? {} : { originAddress: centerGit.originAddress }),
      originPushUrls: centerGit.originPushUrls,
      defaultBranch: centerGit.defaultBranch,
      defaultBranchCommit: centerGit.defaultBranchCommit,
      ...(window.capabilities.has(FLEET_SESSION_CAPABILITY.deliveryBundle) ? { deliveryBundleSupported: true } : {}),
      ...(knownCenters.length > 0 ? { knownCenters } : {}),
      ...(lineage ? { lineage: lineage.witness } : {}),
    });
  }
  if (frame.schema === "fleet.receipt.get/v1") {
    const a = await nodeContext(nodeId, frame.repoId, frame.accessToken),
      canonicalOpId = input.resolveRequestReceipt(a.repoId, frame.opId),
      receipt = await observedRunCenterWriter(
        a.repoId,
        { kind: "receipt-show", opId: canonicalOpId },
        await readerAuth(a, false, requestSignal),
      );
    return immediate({
      schema: "fleet.receipt.result/v1",
      messageId: mid(frame.messageId, "receipt"),
      inReplyTo: frame.messageId,
      opId: frame.opId,
      receipt: receipt as unknown as Record<string, unknown>,
    });
  }

  if (frame.schema === "fleet.blob.get/v1")
    return handleFleetBlobGetFrame({
      nodeId,
      frame,
      nodeContext,
      admitReplicaRead: (node) => replicaAdmission(node),
      repoRoot,
      storage: options.storage,
    });

  if (frame.schema !== "fleet.operational.read/v1") return null;
  const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
  if (frame.repoId !== a.repoId)
    throw new FleetFault(
      "execution_scope_mismatch",
      "Runtime read repository must match the authenticated node request.",
    );
  const businessRead = FLEET_BUSINESS_READ_METHODS.has(frame.method),
    target = resolveTaskReadTargetFromMethod(frame.method, frame.payload) ?? undefined;
  const binding = {
    ...(await (businessRead
      ? replicaAdmission(a, target)
      : frame.method === "repo.access.members.read"
        ? repoAdmission(a)
        : writerAuth(a))),
    connectionSignal: requestSignal,
  };
  markDaemonOperationPhase("repository-admission");
  let result,
    reservation: { readonly release: () => void } | null = null;
  try {
    if (businessRead) {
      const parsed = parseDaemonRpcParams(frame.method, {
        repo: { repoId: a.repoId },
        payload: frame.payload,
      });
      if (!parsed.ok) throw new FleetFault("invalid_field", parsed.errors.join("; "));
      if (frame.method === "observe.tail" && frame.payload.kind !== "events")
        throw new FleetFault(
          "execution_scope_mismatch",
          `observe.tail kind ${String(frame.payload.kind)} is runtime-local and cannot be read through a repository-scoped Fleet read.`,
        );
    }
    if (frame.method === "repo.access.members.read") {
      if (Object.keys(frame.payload).length > 0)
        throw new FleetFault("invalid_field", "The repository directory read takes no payload.");
      if (!options.host.readRepositoryMembers)
        throw new FleetFault("repository_members_unavailable", "The repository directory is unavailable.");
      result = await options.host.readRepositoryMembers(a.repoId, binding);
    } else if (frame.method === "repo.agentRuntime.lifecycle.read") {
      const query = frame.payload as unknown as import("@harness-anything/kernel").DispatchLifecycleQuery;
      if (!validDispatchLifecycleQuery(query))
        throw new FleetFault("invalid_field", "Invalid dispatch lifecycle query.");
      result = await options.host.readDispatchLifecycle(a.repoId, query, binding);
    } else if (frame.method === "repo.agentRuntime.sessions.await") {
      markDaemonOperationPhase("projection-read");
      result = await options.host.awaitRuntimeSessions(
        a.repoId,
        frame.payload as import("../protocol/json-rpc-types.ts").JsonObject,
        binding,
      );
    } else if (frame.method === "repo.tasks.autoClaimCandidates") {
      markDaemonOperationPhase("projection-read");
      result = await options.host.readNodeAutoClaimCandidates(a.repoId, binding);
    } else if (frame.method === "repo.tasks.autoDispatchCandidates") {
      markDaemonOperationPhase("projection-read");
      result = await options.host.readNodeAutoDispatchCandidates(a.repoId, binding);
    } else if (frame.method === "repo.task.show" || frame.method === "repo.task.read") {
      const action = actionForDaemonMethod(
          frame.method,
          frame.payload as import("../protocol/json-rpc-types.ts").JsonObject,
        ),
        descriptor = commandDescriptorForAction(action.kind),
        edgeMode = descriptor.admission["remote-edge"];
      if (
        descriptor.commandClass !== "repo-read" ||
        !("repoCellExecution" in descriptor) ||
        descriptor.repoCellExecution !== "query-only" ||
        edgeMode !== "edge-replica"
      )
        throw new FleetFault("unsupported_command", `${action.kind} is not an allowed remote repository read command.`);
      if (action.kind === "doc-show") reservation = reserveDocShowBudget(nodeId, a.repoId, window.holderId);
      const receipt = await observedRunCenterWriter(a.repoId, action, binding);
      if (reservation) requestSignal.throwIfAborted();
      if (
        "outcome" in receipt &&
        receipt.outcome === "op_rejected" &&
        "code" in receipt &&
        typeof receipt.code === "string" &&
        FLEET_TASK_READ_DENIAL_CODES.has(receipt.code)
      )
        throw new FleetFault(
          receipt.code,
          "rejectionExplanation" in receipt && typeof receipt.rejectionExplanation === "string"
            ? receipt.rejectionExplanation
            : receipt.code,
        );
      const commandReceipt = makeDaemonCommandReceipt(action.kind, receipt);
      result =
        frame.method === "repo.task.show" ? parseDaemonActionResult("repo.task.show", commandReceipt) : commandReceipt;
    } else {
      markDaemonOperationPhase("projection-read");
      if (frame.method === "repo.task.dispatches") {
        const errors = validateTaskDispatchesPayload(frame.payload);
        if (errors.length) throw new FleetFault("invalid_field", errors.join("; "));
      }
      let readPayload = frame.payload as import("../protocol/json-rpc-types.ts").JsonObject;
      const isDetailRead = frame.method === "repo.agentRuntime.tokenUsageDetail",
        isPaginatedDetailRead =
          isDetailRead && (frame.payload.limit !== undefined || frame.payload.cursor !== undefined),
        outerDetailCursor = isDetailRead && typeof frame.payload.cursor === "string" ? frame.payload.cursor : null;
      let detailCursorKey: Buffer | null = null;
      if (isPaginatedDetailRead) {
        const secretBytes = cursorSecretBytesOrNull(options.cursorSecret);
        if (secretBytes === null)
          throw new FleetFault(
            "cursor_secret_unconfigured",
            "Fleet token usage detail pagination requires a configured cursorSecret.",
          );
        detailCursorKey = fleetTokenUsageDetailCursorKey(a.repoId, secretBytes);
        if (outerDetailCursor !== null) {
          const innerCursor = unwrapFleetTokenUsageDetailCursor(detailCursorKey, a.repoId, outerDetailCursor);
          if (innerCursor === null) throw new FleetFault("invalid_cursor", "Token usage detail cursor is invalid.");
          readPayload = { ...readPayload, cursor: innerCursor };
        }
      }
      result = await options.host.read(a.repoId, frame.method, readPayload, binding);
      if (isDetailRead)
        result = finalizeFleetTokenUsageDetailResult(detailCursorKey, a.repoId, outerDetailCursor, result);
      if (frame.method === "repo.fleet.overview.read") {
        const warning = versionWarnings.get(nodeId);
        if (warning !== undefined) {
          const overview = result as unknown as FleetOverviewResult;
          result = { ...overview, warnings: [...new Set([...overview.warnings, warning])] };
        }
      }
    }
  } catch (error) {
    reservation?.release();
    if (error instanceof FleetFault) throw error;
    const code = runtimeErrorCode(error);
    if (code === "resource_exhausted") throw new FleetFault(code, runtimeErrorMessage(error), true);
    if (isReadAuthorizationFault(code)) throw new FleetFault(code, runtimeErrorMessage(error));
    if (code && FLEET_READ_FAULT_CODES.has(code)) throw new FleetFault(code, runtimeErrorMessage(error));
    throw error;
  }
  return deliverWithReservation(
    {
      schema: "fleet.operational.read.result/v1",
      messageId: mid(frame.messageId, "runtime-read"),
      inReplyTo: frame.messageId,
      result: previousDispatchLifecycleReadResult(frame.method, result) as Readonly<Record<string, unknown>>,
      ...(versionWarnings.has(nodeId) ? { versionWarning: versionWarnings.get(nodeId) } : {}),
    },
    reservation,
  );
}
