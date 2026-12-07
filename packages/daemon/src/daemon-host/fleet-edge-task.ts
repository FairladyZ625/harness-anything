import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { readAgentEntityDeclarationSource } from "./agent-entities.ts";
import { fleetMirrorTaskPaths, readFleetMirrorTaskSnapshot } from "./fleet-edge-mirror.ts";
import { readEdgeRuntimeRepository } from "./fleet-edge-runtime-read.ts";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
// Edge-side product write path: routes one `ha task ...` write command through
// the fleet TLS channel, attaches to the center's wait queue for as long as the
// caller is willing to wait, reconnects with full-jitter exponential backoff
// when the transport drops mid-wait (same opId, so the center coalesces), and
// pulls the replica view after an applied outcome so the center effect lands
// in the local mirror.
//
// W3-C class-A sync (design-v2 §3): when the command's task package has local
// registered-harness changes, they ride the same command — uploaded as claims and
// carried with the mirror base cut — so the center validates holder, document
// base, and lifecycle transition as one serial command. A conflict rejects the
// whole command and stages base/local/center into the local root's conflicts; an
// applied outcome auto-pulls and reports the dual-axis mirror outcome.
import {
  commandDescriptorForAction,
  taskCommandsWithoutDocumentChanges,
  taskCompleteCarriesDocumentChanges,
} from "./protocol/daemon-protocol-commands.ts";
import { randomUUID } from "node:crypto";
import { reviewReportRelativePath } from "./reviewer-artifact-publication.ts";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { isUtf8 } from "node:buffer";
import path from "node:path";
import { tmpdir } from "node:os";
import { writeFileDurably } from "@harness-anything/storage";
import {
  classifyTextualArtifactPath,
  consumeKnownError,
  getExecutableEntityAction,
  isHistoricalTaskCleanupAction,
  RAW_ARTIFACT_MAX_BYTES,
  RAW_ARTIFACT_POLICY_ID,
  resolveHarnessLayout,
  sha256Bytes,
} from "@harness-anything/kernel";
import {
  FleetRemoteError,
  readFleetRepositoryMetadataClient,
  runFleetTaskCommandClient,
  runFleetEdgeUploadClient,
  runFleetWriteClient,
} from "./fleet-edge-write.ts";
export { fleetEdgeBackoffMs } from "./fleet-edge-write.ts";
import {
  FleetContractError,
  type FleetDescriptor,
  type FleetRuntimeInstanceSummary,
  type FleetTaskAction,
} from "./fleet/command-protocol.ts";
import { createResourceBudget, DOC_SHOW_BUDGET_LIMITS } from "./fleet/resource-budget.ts";
import {
  openFleetDocContentSink,
  readFleetDocContentMetadata,
  type FleetDocContentMetadata,
} from "./fleet-edge-content.ts";
import {
  applyFleetMirrorCut,
  acceptEdgeWorktreeScanBases,
  fleetMirrorCutFile,
  locateFleetMirrorView,
  readFleetUnresolvedConflicts,
  scanEdgeTaskWorktrees,
  withFleetMirrorLock,
  type FleetMirrorView,
  type FleetStagedConflict,
} from "./fleet-edge-mirror.ts";
import { reclaimEdgeTaskWorktrees } from "./fleet-edge-worktree-reclaim.ts";
import { worktreeAuthoredRelative } from "./worktree-setup.ts";
import { runFleetEdgeTaskCommand, runFleetEdgeWrite } from "./fleet-edge-write.ts";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";

import { prepareEdgeTaskDelivery, type FleetDeliveryTask } from "./fleet-task-delivery.ts";
import {
  edgePrefersFleetDeliveryBundle,
  prepareEdgeCompleteDeliveryBundle,
  prepareEdgeSubmitDeliveryBundle,
} from "./fleet-delivery-bundle.ts";
import { readEdgeRepository } from "./fleet-edge-task-read.ts";
import { runFleetEdgeDocSubmit } from "./fleet-edge-doc-submit.ts";
import { isUnreachableCenterError } from "../fleet-sync/fleet/replica-retry.ts";

export interface FleetEdgeTaskRequest {
  /** Daemon-close lifetime: aborting cancels in-flight center attempts and their retry budget. */
  readonly signal?: AbortSignal;
  readonly failFastOnUnreachable?: boolean;
  readonly rethrowCenterRecovery?: boolean;
  readonly runtimeInstances?: readonly FleetRuntimeInstanceSummary[];
  readonly payload: {
    readonly host: string;
    readonly port: number;
    readonly caPath: string;
    readonly servername?: string;
    readonly spkiSha256?: string;
    readonly spkiPinOnly?: true;
    readonly nodeId: string;
    readonly credential: string;
    readonly executionCredential?: string;
    readonly principalId?: string;
    readonly repoId: string;
    readonly viewRoot: string;
    readonly quotaBytes: number;
    readonly workspaceRoot?: string;
    readonly waitTimeoutMs?: number;
    readonly maxAgeMs?: number;
    readonly maxLagRevisions?: number;
    readonly action: FleetTaskAction;
  };
}
export class FleetEdgeTaskError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FleetEdgeTaskError";
    this.code = code;
  }
}

async function verifyFleetTaskSubmitHolder(input: {
  readonly peer: Parameters<typeof readFleetRepositoryMetadataClient>[0];
  readonly taskId: string;
  readonly executionId?: string;
}): Promise<void> {
  const metadata = await readFleetRepositoryMetadataClient({
    ...input.peer,
    actionKind: "task-submit",
    taskId: input.taskId,
    executionId: input.executionId ?? null,
  });
  if (metadata.actionAllowed !== true)
    throw new FleetEdgeTaskError(
      "authorization_denied",
      "Task submit permission is required before publishing delivery.",
    );
}

type EdgeWriteCut = { readonly revision: number; readonly headDigest: string };
const DOC_SHOW_RANGE_BYTES = 48 * 1024;
const DOC_SHOW_MEMORY_BYTES = 64 * 1024;
const edgeDocShowBudget = createResourceBudget(DOC_SHOW_BUDGET_LIMITS);

export async function runFleetDocShowRange(options: {
  readonly peer: Parameters<typeof runFleetTaskCommandClient>[0];
  readonly action: FleetTaskAction;
  readonly opId: string;
  readonly workspaceRoot: string | null;
  readonly nodeId: string;
  readonly repoId: string;
  readonly request?: (
    input: Parameters<typeof runFleetTaskCommandClient>[0],
  ) => ReturnType<typeof runFleetTaskCommandClient>;
}): Promise<Awaited<ReturnType<typeof runFleetTaskCommandClient>>> {
  const transferRoot = options.workspaceRoot
      ? path.join(resolveHarnessLayout(options.workspaceRoot).localRoot, "fleet-transfers")
      : path.join(tmpdir(), "harness-fleet-transfers"),
    transferKey = `doc-${options.opId}`;
  let metadata = readFleetDocContentMetadata(transferRoot, transferKey),
    sinkHandle = metadata
      ? openFleetDocContentSink({
          rootDir: transferRoot,
          key: transferKey,
          metadata,
          nodeId: options.nodeId,
          repoId: options.repoId,
          opId: options.opId,
        })
      : null,
    reservation: ReturnType<typeof edgeDocShowBudget.reserve> | null = null;
  if (sinkHandle && (await sinkHandle.sink.status(new AbortController().signal)).sealed) {
    // A prior process may have sealed before publishing its command result. The receipt is
    // not durable in this local transfer record, so restart the read rather than appending
    // at a sealed offset or manufacturing a receipt with missing operation metadata.
    sinkHandle.cleanup();
    metadata = null;
    sinkHandle = null;
  }
  const request = options.request ?? runFleetTaskCommandClient;
  try {
    for (;;) {
      const offset = sinkHandle ? (await sinkHandle.sink.status(new AbortController().signal)).durableOffset : 0,
        result = await request({
          ...options.peer,
          opId: `${options.opId}-range-${offset}`,
          action: {
            ...options.action,
            offset,
            length: DOC_SHOW_RANGE_BYTES,
            ...(metadata ? { contentSha256: metadata.sha256, contentRevision: metadata.workspaceRevision } : {}),
          },
        });
      if (result.outcome !== "applied") return result;
      const receipt = result.receipt as Readonly<Record<string, unknown>> | null,
        encoding = receipt?.evidenceContentEncoding;
      if (
        receipt?.evidenceEncoding !== "base64" ||
        typeof receipt.evidence !== "string" ||
        !Number.isSafeInteger(receipt.evidenceOffset) ||
        receipt.evidenceOffset !== offset ||
        typeof receipt.evidenceSize !== "number" ||
        !Number.isSafeInteger(receipt.evidenceSize) ||
        receipt.evidenceSize < 0 ||
        !Number.isSafeInteger(receipt.evidenceWorkspaceRevision) ||
        typeof receipt.evidenceBlobSha256 !== "string" ||
        (encoding !== "utf8" && encoding !== "base64") ||
        typeof receipt.evidenceDone !== "boolean"
      )
        throw new Error("Fleet doc-show range response is malformed");
      const nextMetadata: FleetDocContentMetadata = {
        path: String(options.action.path),
        sha256: String(receipt.evidenceBlobSha256),
        size: Number(receipt.evidenceSize),
        workspaceRevision: Number(receipt.evidenceWorkspaceRevision),
        encoding,
      };
      if (metadata && JSON.stringify(metadata) !== JSON.stringify(nextMetadata))
        throw new Error("Fleet doc-show range content identity changed during read");
      metadata ??= nextMetadata;
      sinkHandle ??= openFleetDocContentSink({
        rootDir: transferRoot,
        key: transferKey,
        metadata,
        nodeId: options.nodeId,
        repoId: options.repoId,
        opId: options.opId,
      });
      reservation ??= edgeDocShowBudget.reserve(
        { nodeId: options.nodeId, repoId: options.repoId, sessionId: options.opId },
        // The durable sink owns the object on disk. Only the current wire chunk is
        // resident, so a large document must not consume the whole object budget.
        { bulkTransfers: 1, memoryBytes: DOC_SHOW_MEMORY_BYTES },
      );
      const chunk = Buffer.from(String(receipt.evidence), "base64");
      await sinkHandle.sink.write(offset, chunk, new AbortController().signal);
      await sinkHandle.sink.flush(new AbortController().signal);
      if (!receipt.evidenceDone) {
        const durable = (await sinkHandle.sink.status(new AbortController().signal)).durableOffset;
        if (chunk.byteLength === 0 || durable <= offset || durable >= metadata.size)
          throw new Error("Fleet doc-show range did not advance");
        continue;
      }
      await sinkHandle.sink.seal(new AbortController().signal);
      const cleanReceipt = {
        ...(result.receipt ?? {}),
        evidenceFile: sinkHandle.sealedPath,
        evidenceSize: metadata.size,
        evidenceContentEncoding: metadata.encoding,
      } as Record<string, unknown>;
      for (const field of [
        "evidence",
        "evidenceEncoding",
        "evidenceOffset",
        "evidenceSize",
        "evidenceDone",
        "evidenceBlobSha256",
        "evidenceSourceRevision",
        "evidenceWorkspaceRevision",
        "evidenceContentEncoding",
      ])
        delete cleanReceipt[field];
      cleanReceipt.evidenceFile = sinkHandle.sealedPath;
      cleanReceipt.evidenceSize = metadata.size;
      cleanReceipt.evidenceContentEncoding = metadata.encoding;
      return { ...result, receipt: cleanReceipt };
    }
  } finally {
    reservation?.release();
    // Keep both partial and sealed files durable across a dropped RPC. A later
    // call resumes the partial prefix or reclaims a sealed handoff after the CLI
    // has consumed its descriptor.
  }
}
const recentAppliedCuts = new Map<string, EdgeWriteCut>();

function edgeReadStateKey(viewRoot: string, repoId: string, nodeId: string): string {
  return `${viewRoot}\u0000${repoId}\u0000${nodeId}`;
}

function rememberAppliedCut(
  viewRoot: string,
  repoId: string,
  nodeId: string,
  cut: EdgeWriteCut | null | undefined,
): void {
  if (!cut || !Number.isSafeInteger(cut.revision) || typeof cut.headDigest !== "string") return;
  const key = edgeReadStateKey(viewRoot, repoId, nodeId),
    previous = recentAppliedCuts.get(key);
  if (!previous || cut.revision >= previous.revision) recentAppliedCuts.set(key, cut);
}

export function recentAppliedCutForEdge(viewRoot: string, repoId: string, nodeId: string): EdgeWriteCut | undefined {
  return recentAppliedCuts.get(edgeReadStateKey(viewRoot, repoId, nodeId));
}

// Conservative task-path predicate for the unresolved-conflict gate. It
// deliberately has no ULID alphabet heuristic, so lowercase generated ids
// and plain ids are both covered. Automatic carry resolves the exact package
// below from its canonical INDEX instead of trusting this prefix predicate.
export function fleetDocPathInTaskPackage(value: string, taskId: string): boolean {
  const match = /^tasks\/([^/]+)\//u.exec(value);
  if (!match) return false;
  const folder = match[1]!;
  return folder === taskId || folder.startsWith(`${taskId}-`);
}

// Folder names alone are only a candidate because legal task ids can contain
// hyphens: `task-direct-other` may be either a slugged `task-direct` package
// or a distinct task id. The canonical package INDEX owns that distinction.
// Returning null on absent/ambiguous metadata fails closed for automatic
// carry, while the center remains the final task/lease authority.
function fleetExactTaskPackagePath(view: FleetMirrorView, workspaceRoot: string, taskId: string): string | null {
  const materializedRoot = resolveHarnessLayout(workspaceRoot).authoredRoot;
  const paths = new Set<string>();
  for (const logical of fleetMirrorTaskPaths(view, taskId)) {
    const match = /^(tasks\/[^/]+)\/INDEX\.md$/u.exec(logical);
    if (!match) continue;
    try {
      const cutBytes = fleetMirrorCutFile(view, logical),
        raw = cutBytes ?? readAuthoredDocumentBytes(materializedRoot, logical),
        body = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      if (body.split(/\r?\n/u).some((line) => line === `task_id: ${taskId}` || line === `taskId: ${taskId}`))
        paths.add(match[1]!);
    } catch (error) {
      consumeKnownError(error);
    }
  }
  return paths.size === 1 ? [...paths][0]! : null;
}

/** A repository read on an edge: answered by the host's edge cell after this edge's own writes land. */
export async function runFleetEdgeRepositoryRead(
  input: {
    readonly userRoot?: string;
    readonly rootDir: string;
    readonly repoId: string;
    readonly action: FleetTaskAction;
  },
  readLocal: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const config = readFleetEdgeConfig(input.userRoot ?? daemonUserRoot(), input.repoId);
  if (!config) return readLocal();
  if (config.repoId !== input.repoId)
    throw Object.assign(new Error("The edge repository configuration is unavailable."), {
      code: "fleet_edge_config_missing",
    });
  const payload = { ...config, workspaceRoot: input.rootDir, action: input.action },
    minCut = recentAppliedCuts.get(edgeReadStateKey(payload.viewRoot, payload.repoId, payload.nodeId));
  const readAtReplicaCut = async (): Promise<Record<string, unknown>> => {
    const receipt = await readLocal(),
      view = locateFleetMirrorView(payload.viewRoot, payload.repoId, payload.nodeId, { includeEntries: false });
    return {
      schema: "command-receipt/v2",
      command: payload.action.kind,
      ok: receipt.outcome === "applied",
      ...receipt,
      ...(view ? { cut: { revision: view.revision, headDigest: view.headDigest } } : {}),
    };
  };
  return readEdgeRepository(
    {
      viewRoot: payload.viewRoot,
      repoId: payload.repoId,
      nodeId: payload.nodeId,
      action: payload.action,
      ...(minCut ? { minCut } : {}),
    },
    () => Promise.resolve(),
    readAtReplicaCut,
  );
}

export async function runFleetEdgeTask(
  input: FleetEdgeTaskRequest,
  readAccessToken?: () => Promise<string | undefined>,
  receiptFormat: "cli" | "domain" = "cli",
): Promise<Record<string, unknown>> {
  const payload = input.payload;
  const signal = input.signal;
  let action = payload.action;
  const readOnly = commandDescriptorForAction(action.kind).commandClass === "repo-read";
  const credential = payload.credential;
  const taskId = typeof action.taskId === "string" ? action.taskId : null;
  const waitMs =
    payload.waitTimeoutMs !== undefined && Number.isSafeInteger(payload.waitTimeoutMs) && payload.waitTimeoutMs > 0
      ? payload.waitTimeoutMs
      : daemonProtocolFleetPolicy.defaultValue.fleet.taskWaitTimeoutMs;
  let opId = randomUUID();
  const peer = {
    readAccessToken,
    hostname: payload.host,
    port: payload.port,
    ca: readFileSync(payload.caPath, "utf8"),
    servername: payload.servername,
    ...(payload.spkiSha256 ? { spkiSha256: payload.spkiSha256 } : {}),
    ...(payload.spkiPinOnly ? { spkiPinOnly: true } : {}),
    nodeId: payload.nodeId,
    credential,
    ...(payload.executionCredential ? { executionCredential: payload.executionCredential } : {}),
    ...(input.runtimeInstances === undefined ? {} : { runtimeInstances: input.runtimeInstances }),
    repoId: payload.repoId,
    ...(signal ? { signal } : {}),
  };
  const workspaceRoot = payload.workspaceRoot ?? null;
  // One edge/view has one registered harness materialization. Hold its round fence
  // across gate check, candidate scan/upload, center command, pull, and local
  // materialization so an A round cannot interleave with B sync (or another
  // A round) between those state-machine edges.
  return withFleetMirrorLock(payload.viewRoot, payload.repoId, async () => {
    if (
      (action.kind === "agent-install" || action.kind === "squad-install") &&
      Object.hasOwn(action, "packageSource") &&
      !Object.hasOwn(action, "declaration")
    ) {
      const decoded = readAgentEntityDeclarationSource(action);
      if ("issues" in decoded) throw new FleetEdgeTaskError(decoded.issues[0]!.code, decoded.issues[0]!.message);
      const {
        packageSource: _packageSource,
        mcpPolicy: _mcpPolicy,
        clearMcpPolicy: _clearMcpPolicy,
        ...resolved
      } = action;
      action = { ...resolved, declaration: decoded.declaration, declarationSource: decoded.source };
    }
    // The unresolved-conflict gate (design §4): while this task's package has a
    // staged, unhandled divergence, its transitions stay blocked — the edge
    // refuses before any upload or center round-trip.
    if (!readOnly && workspaceRoot !== null && taskId !== null && action.kind !== "task-create") {
      const view = locateFleetMirrorView(payload.viewRoot, payload.repoId, payload.nodeId, {
        entriesPrefix: `tasks/${taskId}`,
      });
      const exactPackage = view === null ? null : fleetExactTaskPackagePath(view, workspaceRoot, taskId);
      const belongs = (conflictPath: string): boolean =>
        exactPackage === null
          ? fleetDocPathInTaskPackage(conflictPath, taskId)
          : conflictPath.startsWith(`${exactPackage}/`);
      const open = readFleetUnresolvedConflicts(workspaceRoot, payload.repoId)
        .flatMap((record) => record.paths.map((row) => row.path))
        .filter(belongs);
      if (open.length > 0)
        return {
          schema: "command-receipt/v2",
          ok: false,
          command: action.kind,
          outcome: "op_rejected",
          // The request identity this call already minted; the conflict stays a code + taskId.
          opId,
          ...(receiptFormat === "cli" ? { canonicalOutcome: "op_rejected", mirrorOutcome: "conflict_open" } : {}),
          origin: "fleet-edge",
          code: "conflict_open",
          taskId,
          error: {
            code: "conflict_open",
            hint: `An unresolved staged conflict covers ${[...new Set(open)].sort().join(", ")}; exit explicitly with ha doc conflict resolve|discard-local|overwrite-center before rerunning this task's commands.`,
          },
        } as Record<string, unknown>;
    }
    if (action.kind === "doc-submit" && workspaceRoot !== null)
      return runFleetEdgeDocSubmit({
        payload,
        peer,
        action,
        taskId,
        workspaceRoot,
        waitMs,
        signal,
        opId,
        receiptFormat,
        exactTaskPackagePath: fleetExactTaskPackagePath,
        createError: (code, message) => new FleetEdgeTaskError(code, message),
        rememberAppliedCut: (cut) => rememberAppliedCut(payload.viewRoot, payload.repoId, payload.nodeId, cut),
      });
    if (action.kind === "task-submit" && workspaceRoot !== null && taskId !== null)
      action = await prepareEdgeTaskDelivery({
        workspaceRoot,
        action,
        authorize: async () => {
          const metadata = await readFleetRepositoryMetadataClient({
            ...peer,
            actionKind: "task-submit",
            taskId,
          });
          if (metadata.actionAllowed !== true)
            throw new FleetEdgeTaskError(
              "authorization_denied",
              "Task submit permission is required before publishing delivery.",
            );
          return metadata.personId;
        },
        verifyHolder: async () => {
          // This is deliberately a second center request after permission admission:
          // the center's task-submit metadata path proves node, owner, execution id,
          // lease phase, and expiry before pushWorkerBranch can mutate the remote ref.
          await verifyFleetTaskSubmitHolder({
            peer,
            taskId,
            ...(typeof action.executionId === "string" ? { executionId: action.executionId } : {}),
          });
        },
        readTask: async () => {
          const current = readEdgeRuntimeRepository(
            {
              viewRoot: payload.viewRoot,
              repoId: payload.repoId,
              nodeId: payload.nodeId,
              workspaceRoot,
              principalId: payload.principalId,
            },
            "repo.tasks.runtimeContext.read",
            { taskId },
          );
          if (!current || typeof current !== "object" || !("snapshot" in current))
            throw new FleetEdgeTaskError("task_read_failed", "Replica returned no current task for delivery.");
          return current.snapshot as unknown as FleetDeliveryTask;
        },
      });
    let artifact: FleetDescriptor | undefined;
    if (action.kind === "task-artifact-add") {
      const { source, content, ...target } = action;
      if ((typeof source === "string") === (typeof content === "string"))
        throw new FleetEdgeTaskError("invalid_command", "Artifact requires one file or transcript.");
      const file = typeof source === "string" ? path.resolve(workspaceRoot!, source) : null;
      if (file && statSync(file).size > RAW_ARTIFACT_MAX_BYTES)
        throw new FleetEdgeTaskError("artifact_too_large", "Artifact exceeds the content object limit.");
      [artifact] = await runFleetEdgeUploadClient({
        ...peer,
        timeoutMs: daemonProtocolFleetPolicy.defaultValue.fleet.taskContentTimeoutMs,
        changes: [{ path: String(target.destination), body: file ? readFileSync(file) : Buffer.from(String(content)) }],
      });
      action = target as FleetTaskAction;
    }
    const bundle =
      readOnly || artifact
        ? null
        : action.kind === "decision-review"
          ? await attachDecisionReviewDocs()
          : await attachTaskDocs();
    const commandTimeoutMs =
      waitMs +
      daemonProtocolFleetPolicy.defaultValue.fleet.taskCommandOverheadMs +
      (bundle === null ? 0 : daemonProtocolFleetPolicy.defaultValue.fleet.taskContentTimeoutMs);
    let deadline = Date.now() + commandTimeoutMs;
    const executeCommand = async (
      requestOpId: string,
      deliveryBundle?: FleetDescriptor,
    ): Promise<Awaited<ReturnType<typeof runFleetTaskCommandClient>>> => {
      deadline = Date.now() + commandTimeoutMs;
      return await runFleetEdgeTaskCommand({
        timeoutMs: commandTimeoutMs,
        readOnly,
        ...(signal ? { signal } : {}),
        ...(input.failFastOnUnreachable ? { failFastOnUnreachable: true } : {}),
        write: async () => {
          const remaining = Math.max(1, deadline - Date.now());
          const commandPeer = {
            ...peer,
            repoId: payload.repoId,
            taskId,
            ...(artifact ? { artifact } : {}),
            ...(deliveryBundle ? { deliveryBundle } : {}),
            waitMs,
            timeoutMs: remaining + daemonProtocolFleetPolicy.defaultValue.fleet.receiptResponseOverheadMs,
            docChanges: bundle === null ? undefined : bundle.docChanges,
            mirrorBaseCut: bundle === null ? undefined : bundle.mirrorBaseCut,
          } as Parameters<typeof runFleetTaskCommandClient>[0];
          return action.kind === "doc-show" && action.offset === undefined
            ? runFleetDocShowRange({
                peer: commandPeer,
                action,
                opId: requestOpId,
                workspaceRoot,
                nodeId: payload.nodeId,
                repoId: payload.repoId,
              })
            : runFleetTaskCommandClient({ ...commandPeer, opId: requestOpId, action });
        },
        settle: async () => {
          const remaining = Math.max(1, deadline - Date.now());
          return runFleetEdgeWrite({
            viewRoot: payload.viewRoot,
            repoId: payload.repoId,
            nodeId: payload.nodeId,
            timeoutMs: Math.max(1, deadline - Date.now()),
            ...(signal ? { signal } : {}),
            write: () =>
              runFleetTaskCommandClient({
                ...peer,
                opId: requestOpId,
                repoId: payload.repoId,
                taskId,
                action,
                ...(artifact ? { artifact } : {}),
                ...(deliveryBundle ? { deliveryBundle } : {}),
                waitMs,
                timeoutMs: remaining + daemonProtocolFleetPolicy.defaultValue.fleet.receiptResponseOverheadMs,
                docChanges: bundle === null ? undefined : bundle.docChanges,
                mirrorBaseCut: bundle === null ? undefined : bundle.mirrorBaseCut,
              }),
          });
        },
      });
    };
    let result: Awaited<ReturnType<typeof runFleetTaskCommandClient>>;
    try {
      let deliveryBundle: FleetDescriptor | undefined;
      if (
        action.kind === "task-submit" &&
        workspaceRoot !== null &&
        taskId !== null &&
        typeof action.commitSha === "string" &&
        edgePrefersFleetDeliveryBundle(payload.repoId, workspaceRoot)
      ) {
        deliveryBundle =
          (await prepareEdgeSubmitDeliveryBundle({
            peer,
            viewRoot: payload.viewRoot,
            repoId: payload.repoId,
            nodeId: payload.nodeId,
            workspaceRoot,
            principalId: payload.principalId,
            taskId,
            commitSha: action.commitSha,
            ...(typeof action.executionId === "string" ? { executionId: action.executionId } : {}),
          })) ?? undefined;
      }
      const first = await executeCommand(opId, deliveryBundle).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (first.ok) {
        result = first.value;
      } else if (
        deliveryBundle === undefined &&
        first.error instanceof FleetRemoteError &&
        first.error.code === "delivery_fetch_failed" &&
        action.kind === "task-submit" &&
        workspaceRoot !== null &&
        taskId !== null &&
        typeof action.commitSha === "string"
      ) {
        const fallbackBundle = await prepareEdgeSubmitDeliveryBundle({
          peer,
          viewRoot: payload.viewRoot,
          repoId: payload.repoId,
          nodeId: payload.nodeId,
          workspaceRoot,
          principalId: payload.principalId,
          taskId,
          commitSha: action.commitSha,
          ...(typeof action.executionId === "string" ? { executionId: action.executionId } : {}),
        });
        if (fallbackBundle === null) throw first.error;
        opId = randomUUID();
        result = await executeCommand(opId, fallbackBundle);
      } else {
        throw first.error;
      }
      if (
        deliveryBundle === undefined &&
        result.outcome === "op_rejected" &&
        result.code === "delivery_missing" &&
        action.kind === "task-complete" &&
        workspaceRoot !== null &&
        taskId !== null
      ) {
        const completeBundle = await prepareEdgeCompleteDeliveryBundle({
          peer,
          viewRoot: payload.viewRoot,
          repoId: payload.repoId,
          nodeId: payload.nodeId,
          workspaceRoot,
          principalId: payload.principalId,
          taskId,
          ...(typeof action.executionId === "string" ? { executionId: action.executionId } : {}),
        });
        if (completeBundle !== null) {
          opId = randomUUID();
          result = await executeCommand(opId, completeBundle);
        }
      }
    } catch (error) {
      // Close aborted this attempt: surface the abort instead of a normal command receipt.
      if (signal?.aborted) throw error;
      if (Date.now() >= deadline) throw error;
      if (
        input.rethrowCenterRecovery &&
        ((error instanceof FleetRemoteError && error.code === "CENTER_MOVED" && error.centerMoved) ||
          (input.failFastOnUnreachable && isUnreachableCenterError(error)))
      ) {
        throw error;
      }
      const code =
        error instanceof FleetRemoteError
          ? error.code
          : error instanceof FleetEdgeTaskError
            ? error.code
            : error instanceof FleetContractError
              ? "invalid_frame"
              : typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
                ? error.code
                : "fleet_task_rejected";
      const message = error instanceof Error ? error.message : String(error);
      return {
        schema: "command-receipt/v2",
        ok: false,
        command: action.kind,
        outcome: "op_rejected",
        opId: `fleet:${opId}`,
        ...(receiptFormat === "cli" ? { canonicalOutcome: "op_rejected" } : {}),
        origin: "fleet-edge",
        code,
        rejectionExplanation: message,
        error: { code, message },
      } as Record<string, unknown>;
    }
    const applied = result.outcome === "applied";
    const conflictCode =
      result.outcome === "op_rejected" && result.code !== null && FLEET_DOC_CONFLICT_CODES.includes(result.code)
        ? result.code
        : null;
    let mirror: Record<string, unknown> | null = null;
    const staged: FleetStagedConflict[] = [];
    let acceptedWorktreeChanges = bundle?.acceptedWorktreeChanges ?? null;
    if (applied && action.kind === "task-submit" && workspaceRoot !== null && taskId !== null && bundle !== null) {
      const view = locateFleetMirrorView(payload.viewRoot, payload.repoId, payload.nodeId, {
          entriesPrefix: `tasks/${taskId}`,
        }),
        packagePath = view === null ? null : fleetExactTaskPackagePath(view, workspaceRoot, taskId);
      if (view !== null && packagePath !== null) {
        const closeoutPath = `${packagePath}/closeout.md`,
          carriedCloseout = bundle.docChanges.find((change) => change.path === closeoutPath),
          acceptedBytes = carriedCloseout === undefined ? null : fleetMirrorCutFile(view, closeoutPath);
        if (carriedCloseout !== undefined && acceptedBytes !== null) {
          const layout = resolveHarnessLayout(workspaceRoot),
            syncMatchingCopy = (root: string, expectedSha256: string): boolean => {
              const target = path.join(root, ...closeoutPath.split("/")),
                stat = lstatSync(target, { throwIfNoEntry: false });
              if (!stat?.isFile() || stat.isSymbolicLink()) return false;
              if (sha256Bytes(readAuthoredDocumentBytes(root, closeoutPath)) !== expectedSha256) return false;
              writeFileDurably(target, acceptedBytes);
              return true;
            };
          syncMatchingCopy(layout.authoredRoot, carriedCloseout.candidate.sha256);
          acceptedWorktreeChanges = bundle.acceptedWorktreeChanges.map((change) => {
            if (change.path !== closeoutPath || change.worktreeRoot === undefined) return change;
            const worktreeAuthoredRoot = path.join(change.worktreeRoot, worktreeAuthoredRelative(layout));
            return syncMatchingCopy(worktreeAuthoredRoot, sha256Bytes(change.bytes))
              ? { ...change, bytes: acceptedBytes }
              : change;
          });
        }
      }
    }
    // Any center effect (applied) and any content conflict both end in a pull:
    // applied commands must land in the mirror, and a rejected bundle needs the
    // center bytes staged beside the local ones for the explicit exits.
    if (!readOnly && (applied || conflictCode !== null)) {
      try {
        const settle =
          workspaceRoot === null
            ? null
            : applyFleetMirrorCut(
                payload.viewRoot,
                payload.repoId,
                workspaceRoot,
                applied ? "pull" : "command-rejected",
                {
                  taskId,
                  executionId: typeof result.receipt?.executionId === "string" ? result.receipt.executionId : null,
                  kind: "task-docs",
                  changedPaths: bundle === null ? [] : bundle.docChanges.map((change) => change.path),
                  ...(conflictCode !== null ? { code: conflictCode } : {}),
                },
              );
        staged.push(...(settle?.conflicts ?? []));
        const worktrees =
          workspaceRoot !== null && settle !== null
            ? await reclaimEdgeTaskWorktrees({ ...payload, workspaceRoot }, settle)
            : null;
        mirror = {
          outcome: settle !== null && settle.outcome === "pull_blocked" ? "pull_blocked" : "applied",
          cut: { revision: result.revision ?? 0, headDigest: "" },
          ...(settle !== null && settle.outcome !== "no_view" ? { dirtyPaths: settle.dirtyPaths } : {}),
          ...(worktrees ? { worktrees } : {}),
        };
      } catch (error) {
        consumeKnownError(error);
        mirror = {
          outcome: "pull_failed",

          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const receiptRecord: Record<string, unknown> =
      result.receipt && Object.keys(result.receipt).length > 0
        ? result.receipt
        : { outcome: result.outcome, code: result.code };
    const receipt: Record<string, unknown> = {
      ...receiptRecord,
      outcome: typeof receiptRecord.outcome === "string" ? receiptRecord.outcome : result.outcome,
      ...(typeof receiptRecord.code === "string"
        ? { code: receiptRecord.code }
        : result.code !== null
          ? { code: result.code }
          : {}),
    };
    if (applied) {
      if (workspaceRoot !== null && acceptedWorktreeChanges !== null)
        acceptEdgeWorktreeScanBases(acceptedWorktreeChanges, workspaceRoot);
      rememberAppliedCut(payload.viewRoot, payload.repoId, payload.nodeId, result.appliedCut);
    }
    if (receiptFormat === "domain")
      return {
        ...receipt,
        ...(mirror !== null && (mirror.outcome === "pull_blocked" || mirror.outcome === "pull_failed")
          ? {
              warnings: [
                ...(Array.isArray(receipt.warnings) ? receipt.warnings : []),
                `Center outcome=${result.outcome}; edge mirror=${String(mirror.outcome)}. Sync the replica before relying on local files.`,
              ],
            }
          : {}),
      };
    const ok = applied && (mirror === null || mirror.outcome !== "pull_blocked");
    return {
      schema: "command-receipt/v2",
      ok,
      command: action.kind,
      outcome: result.outcome,
      opId: result.opId !== "" ? result.opId : `fleet:${opId}`,
      revision: result.revision ?? null,
      canonicalOutcome: result.outcome,
      mirrorOutcome: mirror === null ? "not_pulled" : mirror.outcome,
      ...(ok
        ? {}
        : {
            error: {
              code:
                result.code ??
                (mirror !== null && mirror.outcome === "pull_blocked" ? "pull_blocked" : "fleet_task_rejected"),
            },
          }),
      ...(receipt as Record<string, unknown>),
      ...(result.appliedCut ? { appliedCut: result.appliedCut } : {}),
      fleet: {
        origin: "fleet-edge",
        nodeId: payload.nodeId,
        repoId: payload.repoId,
        commandOpId: opId,
        waitOutcome: result.outcome,
      },
      ...(mirror ? { mirror } : {}),
      ...(staged.length
        ? {
            conflicts: staged.map((conflict) => ({
              conflictId: conflict.conflictId,
              paths: conflict.paths,
              dir: conflict.dir,
              exits: ["resolve", "discard-local", "overwrite-center"],
            })),
          }
        : {}),
    } as Record<string, unknown>;
  });

  // PUSHING_DOCS_AND_TRANSITION: gather this task's dirty registered-harness prose
  // (doc-sync-allowed routes only, inside the canonical task package), upload the
  // bytes as claims, and carry descriptors plus the mirror base cut on the
  // command frame.
  async function attachTaskDocs(): Promise<{
    readonly docChanges: readonly {
      readonly path: string;
      readonly baseBlobSha256: string | null;
      readonly policyId: string;
      readonly candidate: FleetDescriptor;
    }[];
    readonly mirrorBaseCut: { readonly revision: number; readonly headDigest: string };
    readonly acceptedWorktreeChanges: Parameters<typeof acceptEdgeWorktreeScanBases>[0];
  } | null> {
    if (
      taskId === null ||
      workspaceRoot === null ||
      (action.kind !== "task-progress-append" &&
        action.kind !== "task-transition" &&
        getExecutableEntityAction(action.kind)?.execution?.lifecycle === undefined) ||
      taskCommandsWithoutDocumentChanges.has(action.kind) ||
      isHistoricalTaskCleanupAction(action)
    )
      return null;
    const view = locateFleetMirrorView(payload.viewRoot, payload.repoId, payload.nodeId, {
      entriesPrefix: `tasks/${taskId}`,
    });
    if (view === null) return null;
    if (
      action.kind === "task-complete" &&
      !taskCompleteCarriesDocumentChanges(action, readFleetMirrorTaskSnapshot(view.viewDir, taskId))
    )
      return null;
    const packagePath = fleetExactTaskPackagePath(view, workspaceRoot, taskId);
    if (packagePath === null) return null;
    const preScan = scanEdgeTaskWorktrees({
      view,
      workspaceRoot,
      taskId,
      packagePath,
      includeReviewWorktrees: action.kind === "task-review-execution",
    });
    const conflict = preScan.blocked.find(
      (row) => row.code === "worktree_workspace_conflict" && row.path.startsWith(`${packagePath}/`),
    );
    if (conflict)
      throw new FleetEdgeTaskError(
        "doc_conflict",
        `Conflicting local edits exist in both task worktree and workspace for ${conflict.path}.`,
      );
    const reportPath =
        action.kind === "task-review-execution" ? reviewReportRelativePath(packagePath, String(action.reviewId)) : null,
      packetPath = reportPath === null ? null : `${reportPath.slice(0, -".md".length)}.json`,
      hasReviewReport = reportPath !== null && preScan.changes.some((change) => change.path === reportPath),
      packageChanges = preScan.changes.filter((change) =>
        action.kind === "task-review-execution"
          ? change.path === reportPath || (hasReviewReport && change.path === packetPath)
          : change.path.startsWith(`${packagePath}/`),
      ),
      rawChanges =
        action.kind === "task-submit"
          ? packageChanges.filter((change) => change.policyId === RAW_ARTIFACT_POLICY_ID)
          : [];
    if (rawChanges.length > 0) {
      const { center: rawCenter } = await runFleetWriteClient({
        ...peer,
        taskId,
        executionId: null,
        channel: "collaborator",
        baseLedgerSha: { repoId: view.repoId, revision: view.revision, headDigest: view.headDigest },
        changes: rawChanges.map((change) => ({
          path: change.path,
          body: Buffer.from(change.bytes),
          baseBlobSha256: change.baseBlobSha256,
          policyId: change.policyId,
          mediaType: change.mediaType,
        })),
      });
      if (rawCenter.outcome !== "applied" && rawCenter.outcome !== "no_changes")
        throw new FleetEdgeTaskError(
          rawCenter.code ?? "doc_sync_failed",
          `Submission artifact sync failed (${rawCenter.code ?? rawCenter.outcome}).`,
        );
      if (rawCenter.outcome === "applied") acceptEdgeWorktreeScanBases(rawChanges, workspaceRoot);
    }
    // Task lifecycle claims are UTF-8 text; raw-policy artifacts travel through doc-submit above on submit.
    const candidates = packageChanges.filter(
      (change) => change.policyId !== RAW_ARTIFACT_POLICY_ID && isUtf8(change.bytes),
    );
    if (candidates.length === 0) return null;
    const descriptors = await runFleetEdgeUploadClient({
      ...peer,
      timeoutMs: daemonProtocolFleetPolicy.defaultValue.fleet.taskContentTimeoutMs,
      changes: candidates.map((change) => ({
        path: change.path,
        body: Buffer.from(change.bytes),
        mediaType: change.mediaType,
      })),
    });
    return {
      docChanges: candidates.map((change, index) => ({
        path: change.path,
        baseBlobSha256: change.baseBlobSha256,
        policyId: change.policyId,
        candidate: descriptors[index]!,
      })),
      mirrorBaseCut: { revision: view.revision, headDigest: view.headDigest },
      acceptedWorktreeChanges: candidates.filter((change) => change.worktreeRoot !== undefined),
    };
  }

  async function attachDecisionReviewDocs(): Promise<{
    readonly docChanges: readonly {
      readonly path: string;
      readonly baseBlobSha256: string | null;
      readonly policyId: string;
      readonly candidate: FleetDescriptor;
    }[];
    readonly mirrorBaseCut: { readonly revision: number; readonly headDigest: string };
    readonly acceptedWorktreeChanges: readonly [];
  } | null> {
    const decisionId = typeof action.decisionId === "string" ? action.decisionId : null,
      reviewId = typeof action.reviewId === "string" ? action.reviewId : null;
    if (decisionId === null || reviewId === null || workspaceRoot === null) return null;
    const reportPath = reviewReportRelativePath(`decisions/decision-${decisionId}`, reviewId);
    if (reportPath === null) return null;
    const packetPath = `${reportPath.slice(0, -".md".length)}.json`,
      view = locateFleetMirrorView(payload.viewRoot, payload.repoId, payload.nodeId, {
        entryPaths: [reportPath, packetPath],
      });
    if (view === null) return null;
    const authoredRoot = resolveHarnessLayout(workspaceRoot).authoredRoot,
      readLocalReviewDoc = (logicalPath: string) => {
        const absolute = path.join(authoredRoot, ...logicalPath.split("/")),
          stat = lstatSync(absolute, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.isSymbolicLink()) return null;
        const classification = classifyTextualArtifactPath(logicalPath);
        if (!classification) return null;
        const bytes = readAuthoredDocumentBytes(authoredRoot, logicalPath);
        if (!isUtf8(bytes)) return null;
        const baseBlobSha256 = view.entries.get(logicalPath)?.sha256 ?? null;
        if (baseBlobSha256 === sha256Bytes(bytes)) return null;
        return { path: logicalPath, bytes, baseBlobSha256, ...classification };
      },
      reportDoc = readLocalReviewDoc(reportPath);
    if (reportDoc === null) return null;
    const packetDoc = readLocalReviewDoc(packetPath),
      candidates = packetDoc === null ? [reportDoc] : [reportDoc, packetDoc],
      descriptors = await runFleetEdgeUploadClient({
        ...peer,
        timeoutMs: daemonProtocolFleetPolicy.defaultValue.fleet.taskContentTimeoutMs,
        changes: candidates.map((change) => ({
          path: change.path,
          body: Buffer.from(change.bytes),
          mediaType: change.mediaType,
        })),
      });
    return {
      docChanges: candidates.map((change, index) => ({
        path: change.path,
        baseBlobSha256: change.baseBlobSha256,
        policyId: change.policyId,
        candidate: descriptors[index]!,
      })),
      mirrorBaseCut: { revision: view.revision, headDigest: view.headDigest },
      acceptedWorktreeChanges: [] as const,
    };
  }
}
const FLEET_DOC_CONFLICT_CODES = Object.freeze(["mirror_behind_center", "base_blob_changed"]);
