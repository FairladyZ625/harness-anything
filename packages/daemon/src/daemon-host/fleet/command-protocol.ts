import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { edgeJoinStateWords } from "@harness-anything/kernel/internal/domain/access-status.ts";
// dec_9284BD6119D453EEECEED62450: command frames only; replica frames live in protocol.ts.
import { TextDecoder } from "node:util";
import {
  actionDeclarations,
  CONTRACT_VERSION_1_0,
  getExecutableEntityAction,
  isContractVersion,
  isContractVersionCompatible,
  type ContractVersion,
  type LedgerCutIdentity,
  type EntityActionInputField,
} from "@harness-anything/kernel";
import { runtimeEffortValues } from "@harness-anything/kernel/runtime-effort";
import { daemonProtocolCommands } from "../protocol/daemon-protocol-commands.ts";
import {
  FLEET_ACTION_PAGE_ROWS,
  FLEET_PATH_COORDINATE_FIELD,
  fleetActionPayloadIssue,
} from "../protocol/daemon-protocol-fleet-validation.ts";
import { isUtcTimestamp } from "../protocol/json-rpc-types.ts";
import type { FleetBackupObject } from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";

export const currentFleetProtocolVersion = CONTRACT_VERSION_1_0;

/** dec_659E15CF: previous minor expires at the end of 2027-02-05 UTC; remove that branch and its fixtures then. */
export function isFleetProtocolVersionCompatible(
  requested: ContractVersion,
  supported: ContractVersion = currentFleetProtocolVersion,
  nowMs = Date.now(),
): boolean {
  return (
    isContractVersionCompatible(requested, supported) &&
    (requested.minor === supported.minor ||
      (requested.minor === supported.minor - 1 && nowMs < Date.parse("2027-02-06T00:00:00.000Z")))
  );
}

const fleetPolicy = daemonProtocolFleetPolicy.defaultValue.fleet;
export const FLEET_FRAME_BYTES = fleetPolicy.frameBytes,
  FLEET_CHUNK_BYTES = fleetPolicy.chunkBytes,
  FLEET_TRANSFER_CHUNK_BYTES = fleetPolicy.transferChunkBytes,
  /** An upload declaration larger than this is an invalid frame; chunks may never write past it. */
  FLEET_UPLOAD_MAX_BYTES = fleetPolicy.uploadMaxBytes,
  /** An unauthenticated connection is cut when its hello has not been admitted within this window. */
  FLEET_HELLO_TIMEOUT_MS = fleetPolicy.helloTimeoutMs,
  /** Failed hello authentications one connection source may produce before its next hello is refused locally. */
  FLEET_HELLO_FAILURE_LIMIT = fleetPolicy.helloFailureLimit,
  FLEET_HELLO_FAILURE_WINDOW_MS = fleetPolicy.helloFailureWindowMs,
  FLEET_PAGE_ROWS = FLEET_ACTION_PAGE_ROWS,
  FLEET_KEY_SEND_WINDOW_BYTES = fleetPolicy.keySendWindowBytes,
  FLEET_SESSION_SEND_WINDOW_BYTES = fleetPolicy.sessionSendWindowBytes;
export type FleetCut = Readonly<{ revision: number; headDigest: string; schemaGeneration: number }>;
export const FLEET_DISASTER_BACKUP_WINDOW_BYTES = 16 * FLEET_CHUNK_BYTES;
// The edge names the exact cut its carried documents were based on — revision
// AND head digest — so a center rollback or same-revision rewrite can never
// pass the mirror gate on numbers alone.
export type FleetMirrorBaseCut = Readonly<{ revision: number; headDigest: string }>;
export type FleetBlob = Readonly<{ sha256: string; size: number; mediaType: string }>;
export type FleetDescriptor = FleetBlob & Readonly<{ ref: string }>;
export type FleetTaskCommandKind = string;
export interface FleetLoginAuthority {
  readonly url: string;
  readonly realm: string;
  readonly clientId: string;
  readonly certificate?: string;
  readonly servername?: string;
  readonly browserUrl?: string;
}
export const FLEET_SESSION_CAPABILITY = {
  extendedLoginAuthority: "login-authority-extended-v1",
  deliveryBundle: "delivery-bundle-v1",
} as const;
export type FleetTaskAction = Readonly<Record<string, unknown>> & { readonly kind: FleetTaskCommandKind };
// Closed per-kind action surface: every field of a fleet task command must be
// declared for its kind. The daemon re-binds principal authority server-side,
// so identity/origin fields are simply absent from every allowlist (the same
// posture as the mode enum in the daemon protocol contract).
/** Transient center admission context; it is validated but never copied into the canonical event. */
export interface FleetRuntimeDispatchContext {
  readonly role: string | null;
  readonly taskId: string | null;
  readonly executionId: string | null;
  /** New owners admit the dispatch and its RuntimeSession in one canonical transaction. */
  readonly launchGeneration?: number;
}
export const fleetBusinessOperationalReadMethods = [
  "repo.tasks.list",
  "repo.task.show",
  "repo.task.read",
  "repo.tasks.document.read",
  "repo.tasks.documents.list",
  "repo.tasks.submissionArtifacts.read",
  "observe.tail",
  "repo.events.read",
  "repo.agentRuntime.events.read",
  "repo.agentRuntime.tokenUsage",
  "repo.agentRuntime.tokenUsageDetail",
  "repo.artifacts.list",
  "repo.agenda.read",
] as const;
const fleetOperationalReadMethods = [
  "repo.tasks.runtimeContext.read",
  "repo.agentRuntime.lifecycle.read",
  "repo.agentRuntime.sessions.await",
  "repo.task.dispatches",
  "repo.access.members.read",
  "repo.fleet.overview.read",
  "repo.policy.metadata.read",
  "repo.tasks.autoClaimCandidates",
  "repo.tasks.autoDispatchCandidates",
  ...fleetBusinessOperationalReadMethods,
] as const;
type FleetOperationalReadMethod = (typeof fleetOperationalReadMethods)[number];
type Msg<S extends string, P extends object = object> = S extends string
  ? Readonly<{ schema: S; messageId: string; accessToken?: string }> & Readonly<P>
  : never;
export type { FleetDeviceLoginNotice } from "@harness-anything/kernel";
import type { FleetDeviceLoginNotice } from "@harness-anything/kernel";

export interface FleetRuntimeInstanceSummary {
  readonly instanceId: string;
  readonly kindId: string;
  readonly models: readonly string[];
  readonly enabled: boolean;
}
export type FleetFrameV1 =
  | Msg<"fleet.edge.link.create/v1", { repoId: string; repoIds: readonly string[] }>
  | Msg<"fleet.edge.link.created/v1", { inReplyTo: string; result: import("./edge-join.ts").EdgeJoinCreated }>
  | Msg<
      "fleet.node.unregister/v1",
      {
        repoId: string;
        request: Readonly<{
          nodeId: string;
          confirm?: boolean;
          force?: boolean;
          operationId?: string;
          expectedVersion?: string;
        }>;
      }
    >
  | Msg<"fleet.node.unregister.result/v1", { inReplyTo: string; result: Readonly<Record<string, unknown>> }>
  | Msg<
      "fleet.edge.join/v1",
      {
        joinId: string;
        inviteToken?: string;
        accessToken: string;
        recovery?: import("./edge-join-admission.ts").EdgeJoinRecovery;
      }
    >
  | Msg<"fleet.edge.join.status/v1", { joinId: string; accessToken: string }>
  | Msg<"fleet.edge.join.status.result/v1", { inReplyTo: string } & import("./edge-join.ts").EdgeJoinStatusResult>
  | Msg<
      "fleet.edge.join.result/v1",
      {
        inReplyTo: string;
        joinId: string;
        nodeId: string;
        personId: string;
        credential: string;
        repositories: readonly {
          readonly repoId: string;
          readonly harnessYaml: string;
          readonly originUrl: string | null;
          readonly originAddress?: string | null;
          readonly originPushUrls: readonly string[];
          readonly defaultBranch: string | null;
          readonly defaultBranchCommit: string | null;
        }[];
      }
    >
  | Msg<"fleet.device.sessions.revoke/v1">
  | Msg<"fleet.device.sessions.revoked/v1", { inReplyTo: string }>
  | Msg<"fleet.device.login/v1", FleetDeviceLoginNotice>
  | Msg<"fleet.device.login.result/v1", { inReplyTo: string }>
  | Msg<
      "fleet.session.hello/v1",
      {
        protocolVersion: ContractVersion;
        nodeId: string;
        credential: string;
        buildCommit?: string | null;
        capabilities?: readonly string[];
        runtimeInstances?: readonly FleetRuntimeInstanceSummary[];
      }
    >
  | Msg<
      "fleet.session.ready/v1",
      {
        inReplyTo: string;
        sessionId: string;
        maxFrameBytes: number;
        chunkBytes: number;
        centerBuildCommit?: string | null;
        versionWarning?: string;
        loginAuthority?: FleetLoginAuthority | null;
      }
    >
  | Msg<
      "fleet.repo.metadata.get/v1",
      {
        executionCredential?: string;
        /** Omit for permission only; null proves the current holder, a string targets that execution. */
        executionId?: string | null;
        includeGitMetadata?: boolean;
        repoId: string;
        actionKind?: string;
        taskId?: string;
        resumePosition?: { readonly history: string; readonly sequence: number; readonly revision: number };
      }
    >
  | Msg<
      "fleet.repo.metadata.result/v1",
      {
        inReplyTo: string;
        repoId: string;
        baseLedgerSha: LedgerCutIdentity;
        writerEpoch: number;
        /** The center's replication head when it answered; an edge sync waits for its stream to reach it. */
        replicationSequence: number | null;
        personId: string;
        actionAllowed: boolean | null;
        /** Git facts used by an edge before it materializes a task worktree. */
        originUrl: string | null;
        /** Copyable center origin for edge join guidance; credentials are scrubbed. */
        originAddress?: string | null;
        originPushUrls: readonly string[];
        defaultBranch: string | null;
        defaultBranchCommit: string | null;
        deliveryBundleSupported?: boolean;
        lineage?: {
          readonly ledgerGeneration: number;
          readonly tipHash: string | null;
          readonly revision: number;
          readonly resumeAvailable: boolean;
        };
      }
    >
  | Msg<"fleet.receipt.get/v1", { repoId: string; opId: string }>
  | Msg<"fleet.receipt.result/v1", { inReplyTo: string; opId: string; receipt: Readonly<Record<string, unknown>> }>
  | Msg<"fleet.disaster-backup.latest/v1", { repoId: string }>
  | Msg<"fleet.disaster-backup.latest.result/v1", { inReplyTo: string; repoId: string; manifest: FleetBackupObject }>
  | Msg<"fleet.disaster-backup.read/v1", { repoId: string; manifestSha256: string; sha256: string; offset: number }>
  | Msg<
      "fleet.disaster-backup.read.result/v1",
      {
        inReplyTo: string;
        repoId: string;
        sha256: string;
        offset: number;
        size: number;
        encoding: "identity" | "gzip";
        dataBase64: string;
      }
    >
  | Msg<"fleet.blob.get/v1", { repoId: string; sha256: string; offset?: number; length?: number }>
  | Msg<
      "fleet.blob.get.result/v1",
      {
        inReplyTo: string;
        repoId: string;
        sha256: string;
        totalSize: number;
        offset: number;
        dataBase64: string;
        eof: boolean;
      }
    >
  | Msg<"fleet.upload.begin/v1", { repoId: string; opId: string; content: FleetBlob }>
  | Msg<
      "fleet.upload.ready/v1",
      {
        inReplyTo: string;
        uploadId: string;
        resumeOffset: number;
        status: "receiving" | "already_staged";
        replicationSequence: number | null;
      }
    >
  | Msg<"fleet.upload.chunk/v1", { uploadId: string; opId: string; offset: number; dataBase64: string }>
  | Msg<"fleet.upload.finish/v1", { uploadId: string; opId: string }>
  | Msg<
      "fleet.upload.result/v1",
      {
        inReplyTo: string;
        status: "staged" | "already_staged";
        descriptor: FleetDescriptor;
        replicationSequence: number | null;
      }
    >
  | Msg<
      "fleet.doc.submit/v1",
      {
        opId: string;
        executionCredential?: string;
        taskId?: string;
        repoId: string;
        executionId: string | null;
        writerEpoch: number;
        baseLedgerSha: LedgerCutIdentity;
        changes: readonly FleetDocChange[];
      }
    >
  | Msg<
      "fleet.doc.result/v1",
      {
        inReplyTo: string;
        outcome: "applied" | "queued" | "pending" | "no_changes" | "op_rejected" | "indeterminate";
        opId: string;
        revision: number | null;
        replicationSequence: number | null;
        code: string | null;
        receipt: Readonly<Record<string, unknown>>;
      }
    >
  | Msg<
      "fleet.task.command/v1",
      {
        executionCredential?: string;
        artifact?: FleetDescriptor;
        deliveryBundle?: FleetDescriptor;
        writerEpoch: number;
        opId: string;
        repoId: string;
        taskId: string | null;
        action: FleetTaskAction;
        docChanges: readonly FleetDocChange[] | null;
        mirrorBaseCut: FleetMirrorBaseCut | null;
      }
    >
  | Msg<
      "fleet.task.result/v1",
      {
        inReplyTo: string;
        outcome: "applied" | "op_rejected";
        opId: string;
        revision: number | null;
        /** Center replication head after this command; a write-then-read waits for the edge to apply it. */
        replicationSequence: number | null;
        appliedCut?: FleetCut | null;
        code: string | null;
        receipt: Readonly<Record<string, unknown>> | null;
      }
    >
  | Msg<
      "fleet.schedule.command/v1",
      {
        writerEpoch: number;
        opId: string;
        repoId: string;
        scheduleId: string;
        action: Readonly<Record<string, unknown>> & { readonly kind: string };
      }
    >
  | Msg<
      "fleet.schedule.result/v1",
      {
        inReplyTo: string;
        opId: string;
        outcome: "applied" | "queued" | "pending" | "no_changes" | "op_rejected" | "indeterminate";
        revision: number | null;
        /** Center replication head after this command; applied edge writes wait until it is local. */
        replicationSequence: number | null;
        code: string | null;
        receipt: Readonly<Record<string, unknown>>;
      }
    >
  | Msg<
      "fleet.runtime.event/v1",
      {
        writerEpoch: number;
        repoId: string;
        opId: string;
        eventType: string;
        payload: Readonly<Record<string, unknown>>;
        result: FleetDescriptor | null;
        dispatchContext: FleetRuntimeDispatchContext | null;
      }
    >
  | Msg<
      "fleet.runtime.event.result/v1",
      {
        inReplyTo: string;
        replicationSequence: number | null;
        event: Readonly<Record<string, unknown>> | null;
        receipt: Readonly<Record<string, unknown>>;
      }
    >
  | Msg<
      "fleet.runtime.archive/v1",
      { writerEpoch: number; repoId: string; opId: string; archive: Readonly<Record<string, unknown>> }
    >
  | Msg<
      "fleet.runtime.archive.result/v1",
      { inReplyTo: string; replicationSequence: number | null; receipt: Readonly<Record<string, unknown>> }
    >
  | Msg<
      "fleet.operational.read/v1",
      {
        repoId: string;
        method: FleetOperationalReadMethod;
        payload: Readonly<Record<string, unknown>>;
      }
    >
  | Msg<
      "fleet.operational.read.result/v1",
      {
        inReplyTo: string;
        result: Readonly<Record<string, unknown>>;
        /** Session metadata stays outside the closed operational read result. */
        versionWarning?: string;
      }
    >
  | Msg<
      "fleet.transfer.begin/v1",
      {
        correlationId: string;
        direction: "request" | "response";
        repoId: string;
        totalBytes: number;
        sha256: string;
      }
    >
  | Msg<"fleet.transfer.chunk/v1", { transferId: string; sequence: number; offset: number; dataBase64: string }>
  | Msg<"fleet.transfer.end/v1", { transferId: string; totalBytes: number; sha256: string }>
  | Msg<
      "fleet.switchover.candidate.register/v1",
      {
        repoId: string;
        targetExternalUrl: string;
        targetLoginUrl: string;
        targetSpkiSha256: string;
        targetServername?: string;
        targetLoginCertificate?: string;
        targetLoginServername?: string;
      }
    >
  | Msg<
      "fleet.switchover.candidate.register.result/v1",
      { inReplyTo: string; repoId: string; nodeId: string; registeredAt: string }
    >
  | Msg<
      "fleet.switchover.status/v1",
      {
        repoId: string;
        expectedTargetNodeId: string;
        waitForCut?: Readonly<{
          finalRevision: number;
          tipHash: string;
          history: string;
          sequence: number;
          timeoutMs: number;
        }>;
        requireSwitchoverAdmin?: boolean;
        sourceCertificatePem?: string;
      }
    >
  | Msg<
      "fleet.switchover.status.result/v1",
      {
        inReplyTo: string;
        repoId: string;
        nodeId: string;
        mode: "local" | "remote-edge" | "remote-proxy" | "remote-center" | null;
        connected: boolean;
        syncFailureCode: string | null;
        availableDiskBytes: number;
        writerEpoch: number;
        cut: Readonly<{
          repoId: string;
          revision: number;
          tipHash: string;
          history: string;
          sequence: number;
        }> | null;
      }
    >
  | Msg<
      "fleet.switchover.slots.stage/v1",
      {
        repoId: string;
        switchoverId: string;
        expectedTargetNodeId: string;
        batchIndex: number;
        totalBatches: number;
        totalSlots: number;
        slots: readonly Readonly<{
          repoId: string;
          nodeId: string;
          history: string;
          ack: Readonly<{
            durable: Readonly<{ history: string; sequence: number; revision: number }>;
            applied: Readonly<{ history: string; sequence: number; revision: number }>;
          }> | null;
        }>[];
        cededProof: Readonly<{
          schema: "center-switchover-ceded-proof/v1";
          repoId: string;
          switchoverId: string;
          sourceNodeId: string;
          targetNodeId: string;
          oldEpoch: number;
          cededEpoch: number;
          finalRevision: number;
          tipHash: string;
          fencedAt: string;
          sourceCertificatePem: string;
          signatureBase64: string;
        }>;
      }
    >
  | Msg<
      "fleet.switchover.slots.stage.result/v1",
      {
        inReplyTo: string;
        repoId: string;
        switchoverId: string;
        batchIndex: number;
        receivedSlots: number;
      }
    >
  | Msg<
      "fleet.switchover.activate/v1",
      {
        repoId: string;
        switchoverId: string;
        expectedTargetNodeId: string;
        expectedOldEpoch: number;
        newEpoch: number;
        frozenCut: Readonly<{
          repoId: string;
          finalRevision: number;
          tipHash: string;
          history: string;
          sequence: number;
        }>;
        sourceReplicationLogWindow: readonly Readonly<{
          sequence: number;
          revision: number;
          outcomeOpId: string | null;
          writerJson: string | null;
        }>[];
        retentionWindowCommits: number;
        replicationSlots?: readonly Readonly<{
          repoId: string;
          nodeId: string;
          history: string;
          ack: Readonly<{
            durable: Readonly<{ history: string; sequence: number; revision: number }>;
            applied: Readonly<{ history: string; sequence: number; revision: number }>;
          }> | null;
        }>[];
        stagedSlotCount?: number;
        stagedSlotsDigest?: string;
        cededProof: Readonly<{
          schema: "center-switchover-ceded-proof/v1";
          repoId: string;
          switchoverId: string;
          sourceNodeId: string;
          targetNodeId: string;
          oldEpoch: number;
          cededEpoch: number;
          finalRevision: number;
          tipHash: string;
          fencedAt: string;
          sourceCertificatePem: string;
          signatureBase64: string;
        }>;
        targetExternalUrl?: string;
        targetLoginUrl?: string;
      }
    >
  | Msg<
      "fleet.switchover.activate.result/v1",
      {
        inReplyTo: string;
        activation: Readonly<{
          switchoverId: string;
          repoId: string;
          oldEpoch: number;
          newEpoch: number;
          finalRevision: number;
          tipHash: string;
          replicationHistory: string;
          replicationSequence: number;
          retainedLogMinSequence: number;
          retainedLogRowCount: number;
          promotedAt: string;
        }>;
      }
    >
  | Msg<
      "fleet.switchover.invalidate/v1",
      {
        repoId: string;
        switchoverId: string;
        expectedTargetNodeId: string;
        cededEpoch: number;
        cededProof: Readonly<{
          schema: "center-switchover-ceded-proof/v1";
          repoId: string;
          switchoverId: string;
          sourceNodeId: string;
          targetNodeId: string;
          oldEpoch: number;
          cededEpoch: number;
          finalRevision: number;
          tipHash: string;
          fencedAt: string;
          sourceCertificatePem: string;
          signatureBase64: string;
        }>;
      }
    >
  | Msg<
      "fleet.switchover.invalidate.result/v1",
      {
        inReplyTo: string;
        targetNeverActivated: boolean;
        targetInvalidated: boolean;
        observedTargetEpoch: number;
      }
    >
  | Msg<
      "fleet.error/v1",
      {
        inReplyTo: string;
        code: string;
        message: string;
        retryable: boolean;
        resumeOffset: number | null;
        centerMoved?: {
          readonly newExternalUrl: string;
          readonly newLoginUrl: string;
          readonly newEpoch: number;
          readonly spkiSha256: string;
        };
      }
    >;
export type FleetDocChange = Readonly<{
  path: string;
  baseBlobSha256: string | null;
  policyId: string;
  candidate: FleetDescriptor;
}>;
export class FleetContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FleetContractError";
  }
}
export class FleetUtf8LineDecoder {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  #buffer = "";
  push(chunk: Uint8Array): readonly string[] {
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    for (;;) {
      const end = this.#buffer.indexOf("\n");
      if (end < 0) break;
      lines.push(this.#buffer.slice(0, end));
      this.#buffer = this.#buffer.slice(end + 1);
    }
    if (Buffer.byteLength(this.#buffer) > FLEET_FRAME_BYTES)
      throw new FleetContractError("Fleet frame exceeds 98304 bytes");
    return lines;
  }
  finish(): readonly string[] {
    this.#buffer += this.#decoder.decode();
    if (this.#buffer.length) throw new FleetContractError("Fleet stream ended mid-frame");
    return [];
  }
}
type RecordValue = Readonly<Record<string, unknown>>;
type Check = (value: unknown) => boolean;
type FrameCheck = (value: unknown, inbound?: boolean) => boolean;
const id: Check = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/u.test(value),
  text: Check = (value) => typeof value === "string" && value.length > 0 && value.length <= 512;
const uint: Check = (value) => Number.isSafeInteger(value) && Number(value) >= 0,
  sha64: Check = (value) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value),
  gitCommitSha: Check = (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
// Document bodies (task plans, schedule missions) cross the wire whole; their
// upper bound is the body budget, with the frame cap as the outer limit.
const bodyText: Check = (value) => typeof value === "string" && value.length > 0 && value.length <= 32 * 1024;
const accessToken: Check = (value) =>
  typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 16 * 1024;
const nullable =
    (check: FrameCheck): FrameCheck =>
    (value, inbound = false) =>
      value === null || check(value, inbound),
  one =
    (...values: readonly unknown[]): Check =>
    (value) =>
      values.includes(value);
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const shape =
  (fields: Readonly<Record<string, Check>>): Check =>
  (value) =>
    record(value) &&
    Object.keys(value).length === Object.keys(fields).length &&
    Object.entries(fields).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
const responseShape =
  (
    fields: Readonly<Record<string, FrameCheck>>,
    required: readonly string[],
    retiredFields: readonly string[] = [],
  ): FrameCheck =>
  (value, inbound = false) =>
    record(value) &&
    required.every((field) => Object.hasOwn(value, field)) &&
    retiredFields.every((field) => !Object.hasOwn(value, field)) &&
    Object.entries(value).every(([field, entry]) =>
      Object.hasOwn(fields, field) ? fields[field]!(entry, inbound) : inbound,
    );
const requiredResponseShape = (
  fields: Readonly<Record<string, FrameCheck>>,
  retiredFields: readonly string[] = [],
): FrameCheck => responseShape(fields, Object.keys(fields), retiredFields);
const loginAuthority: FrameCheck = (value, inbound = false) =>
  record(value) &&
  (inbound || (Object.keys(value).length >= 3 && Object.keys(value).length <= 6)) &&
  typeof value.url === "string" &&
  typeof value.realm === "string" &&
  typeof value.clientId === "string" &&
  (inbound
    ? Object.entries(value).every(
        ([field, entry]) => !["certificate", "servername", "browserUrl"].includes(field) || typeof entry === "string",
      )
    : Object.values(value).every((field) => typeof field === "string"));
const array =
  (check: FrameCheck, maximum: number = FLEET_PAGE_ROWS): FrameCheck =>
  (value, inbound = false) =>
    Array.isArray(value) && value.length <= maximum && value.every((item) => check(item, inbound));
const logicalPath: Check = (value) =>
  typeof value === "string" &&
  value === value.normalize("NFC") &&
  value.length <= 512 &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
const base64: Check = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.from(value, "base64").byteLength <= FLEET_CHUNK_BYTES &&
  Buffer.from(value, "base64").toString("base64") === value;
const base64OrEmpty: Check = (value) => value === "" || base64(value);
const disasterBackupData: Check = (value) => {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(FLEET_DISASTER_BACKUP_WINDOW_BYTES / 3)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= FLEET_DISASTER_BACKUP_WINDOW_BYTES && bytes.toString("base64") === value;
};
const cut = shape({
    revision: uint,
    headDigest: (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value),
    schemaGeneration: uint,
  }),
  ledgerCut = shape({
    repoId: id,
    revision: uint,
    headDigest: (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value),
  }),
  mirrorBaseCutShape = shape({
    revision: uint,
    headDigest: (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value),
  });
const uploadSize: Check = (value) => uint(value) && Number(value) <= FLEET_UPLOAD_MAX_BYTES,
  blob = shape({ sha256: sha64, size: uploadSize, mediaType: text }),
  descriptor = shape({
    ref: (value) => typeof value === "string" && /^doc-sync-claims\/[A-Za-z0-9_-]{1,96}$/u.test(value),
    sha256: sha64,
    size: uint,
    mediaType: text,
  });
const boolean: Check = (value) => typeof value === "boolean",
  positiveInt: Check = (value) => Number.isSafeInteger(value) && Number(value) > 0;
const switchoverReplicationSlotShape = shape({
  repoId: id,
  nodeId: text,
  history: text,
  ack: nullable(
    shape({
      durable: shape({ history: text, sequence: uint, revision: uint }),
      applied: shape({ history: text, sequence: uint, revision: uint }),
    }),
  ),
});
const switchoverCededProofShape = shape({
  schema: one("center-switchover-ceded-proof/v1"),
  repoId: id,
  switchoverId: text,
  sourceNodeId: text,
  targetNodeId: text,
  oldEpoch: positiveInt,
  cededEpoch: positiveInt,
  finalRevision: uint,
  tipHash: text,
  fencedAt: text,
  sourceCertificatePem: bodyText,
  signatureBase64: bodyText,
});
const optionalShape =
  (fields: Readonly<Record<string, Check>>, required: readonly string[]): Check =>
  (value) =>
    record(value) &&
    required.every((field) => Object.hasOwn(value, field)) &&
    Object.entries(value).every(([field, entry]) => Object.hasOwn(fields, field) && fields[field]!(entry));
/* The command declaration is the fleet surface: admission chooses the route and
 * its input contract closes the wire object. Adding a command never requires a
 * second fleet list or validator. */
const fieldName = (name: string) => name.slice(2).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase()),
  isFleetForwardCommand = (command: (typeof daemonProtocolCommands)[number]) =>
    (command.admission["remote-edge"] === "via-center-forward" && command.path[0] !== "schedule") ||
    // Execution-bound doc-show resolves frozen submission blobs at the center.
    command.id === "doc-show" ||
    // Cross-machine BFF/CLI remote runtime control executes through center single-write queue.
    command.id === "runtime-cancel" ||
    command.id === "runtime-steer",
  fleetCommand = (kind: string) =>
    daemonProtocolCommands.find((command) => command.id === kind && isFleetForwardCommand(command)) ??
    daemonProtocolCommands.find(
      (command) => "actionKind" in command && command.actionKind === kind && isFleetForwardCommand(command),
    ),
  declaredActionFields = (kind: string): readonly EntityActionInputField[] | null => {
    if (kind === "runtime-cancel")
      return [
        { field: "runtimeSessionId", type: "string", required: true },
        { field: "ruling", type: "string", required: false },
        { field: "reason", type: "string", required: false },
        { field: "idempotencyKey", type: "string", required: false },
      ];
    if (kind === "runtime-steer")
      return [
        { field: "runtimeSessionId", type: "string", required: false },
        { field: "dispatchId", type: "string", required: false },
        { field: "prompt", type: "string", required: true },
        { field: "expected", type: "json-object", required: false },
        { field: "idempotencyKey", type: "string", required: false },
      ];
    const command = fleetCommand(kind);
    if (!command) return null;
    const fields = new Map<string, EntityActionInputField>(),
      entity = getExecutableEntityAction(kind);
    const add = (field: EntityActionInputField) => {
      if (field.wire?.omit) {
        fields.set(field.field, field);
        return;
      }
      if (field.cli?.jsonSchema) {
        fields.delete(field.field);
        for (const nested of field.cli.jsonSchema.fields) fields.set(nested.field, nested);
      } else {
        const prior = fields.get(field.field);
        fields.set(field.field, { ...prior, ...field, wire: { ...prior?.wire, ...field.wire } });
      }
    };
    for (const input of command.inputs) {
      const declaration = input as typeof input & {
        readonly field?: string;
        readonly projection?: string;
        readonly codec?: string;
        readonly maxLength?: number;
        readonly wire?: EntityActionInputField["wire"];
      };
      if (declaration.jsonAllowedFields) {
        add({
          field: declaration.field ?? fieldName(input.name),
          type: "string",
          required: false,
          wire: { omit: true },
        });
        continue;
      }
      add({
        field: declaration.field ?? fieldName(input.name),
        type:
          input.kind === "boolean" || declaration.projection === "boolean"
            ? "boolean"
            : declaration.projection === "number"
              ? "number"
              : input.kind === "repeated"
                ? "string-array"
                : declaration.projection === "json-object" || declaration.codec === "json"
                  ? "json-object"
                  : "string",
        required: input.required,
        ...(input.enum ? { enum: input.enum } : {}),
        ...(input.regex && declaration.projection !== "number" ? { regex: input.regex } : {}),
        wire: {
          ...(declaration.maxLength === undefined ? {} : { maxLength: declaration.maxLength }),
          ...declaration.wire,
        },
      });
    }
    for (const input of entity?.input.fields ?? []) add(input);
    if ("payloadFields" in command)
      for (const field of command.payloadFields as readonly EntityActionInputField[]) add(field);
    const positional = "positional" in command && typeof command.positional === "string" ? command.positional : null;
    if ("positionalFields" in command && Array.isArray(command.positionalFields))
      for (const field of command.positionalFields) add({ field, type: "string", required: true });
    else if (positional) add({ field: positional, type: "string", required: true });
    for (const token of command.syntaxPath ?? command.path) {
      const match = token.match(/^<([a-z][a-z0-9-]*)>$/u);
      if (match) {
        const name =
          positional ?? (match[1] === "id" && entity ? `${entity.target.kind}Id` : fieldName(`--${match[1]}`));
        if (!fields.has(name)) add({ field: name, type: "string", required: true });
      }
    }
    if ("actionDefaults" in command && command.actionDefaults)
      for (const [field, value] of Object.entries(command.actionDefaults))
        if (typeof value === "string") add({ field, type: "string", required: false, enum: [value] });
        else if (value === null) add({ field, type: "string", required: false, wire: { nullable: true } });
        else if (record(value)) add({ field, type: "json-object", required: false });
        else if (typeof value === "boolean") add({ field, type: "boolean", required: false });
    // The CLI marks a caller-typed path selection with its coordinate. It is a transport
    // marker rather than a user input: the closed fleet frame must carry it so the center
    // translates the selection exactly as a local daemon call does.
    fields.set(FLEET_PATH_COORDINATE_FIELD.field, FLEET_PATH_COORDINATE_FIELD);
    return [...fields.values()].filter((field) => !field.wire?.omit);
  };
const checkFields = (fields: readonly EntityActionInputField[], value: RecordValue): boolean =>
  fleetActionPayloadIssue(fields, value) === null;
const taskAction: Check = (value) => {
  if (!record(value) || typeof value.kind !== "string") return false;
  const fields = declaredActionFields(value.kind);
  const { kind: _kind, ...payload } = value;
  if (value.kind === "doc-show") {
    const { offset, length, contentSha256, contentRevision, ...base } = payload;
    if (
      (offset !== undefined && (!Number.isSafeInteger(offset) || Number(offset) < 0)) ||
      (length !== undefined &&
        (!Number.isSafeInteger(length) || Number(length) <= 0 || Number(length) > FLEET_CHUNK_BYTES))
    )
      return false;
    const hasContentSha256 = contentSha256 !== undefined,
      hasContentRevision = contentRevision !== undefined;
    return (
      fields !== null &&
      checkFields(fields, base) &&
      hasContentSha256 === hasContentRevision &&
      (!hasContentSha256 ||
        (offset !== undefined && length !== undefined && sha64(contentSha256) && uint(contentRevision)))
    );
  }
  return fields !== null && checkFields(fields, payload);
};
export const isFleetTaskAction = taskAction;
/** The named reason a fleet task action fails its closed declaration; null means it is valid. */
function fleetTaskActionIssue(value: unknown): string | null {
  if (!record(value) || typeof value.kind !== "string") return "action.kind must be a non-empty string";
  const fields = declaredActionFields(value.kind);
  if (fields === null) return `action kind ${value.kind} is not a via-center-forward command`;
  const { kind: _kind, ...payload } = value,
    unknown = Object.keys(payload).find((field) => !fields.some((candidate) => candidate.field === field));
  if (unknown !== undefined) return `action field ${unknown} is not declared for ${value.kind}`;
  const missing = fields.find(
    (field) => (field.wire?.required ?? field.required) && !Object.hasOwn(payload, field.field),
  );
  if (missing !== undefined) return `action field ${missing.field} is required for ${value.kind}`;
  const issue = fleetActionPayloadIssue(fields, payload);
  return issue === null ? null : `${issue} does not match its declared shape`;
}
const scheduleActionShapes: Readonly<Record<string, Check>> = {
    "schedule-create": (value) =>
      optionalShape(
        {
          kind: one("schedule-create"),
          scheduleId: id,
          name: text,
          mode: one("detect", "remediate"),
          everyMs: (item) => positiveInt(item) && Number(item) >= 60_000,
          cronExpression: text,
          timezone: text,
          agentId: id,
          squadId: id,
          mission: bodyText,
          reasoningEffort: one(...runtimeEffortValues),
          fast: boolean,
          cwd: logicalPath,
          disabled: boolean,
          idempotencyKey: text,
        },
        ["kind", "scheduleId", "name", "mode", "mission"],
      )(value) &&
      record(value) &&
      Object.hasOwn(value, "agentId") !== Object.hasOwn(value, "squadId") &&
      Object.hasOwn(value, "everyMs") !== Object.hasOwn(value, "cronExpression") &&
      Object.hasOwn(value, "cronExpression") === Object.hasOwn(value, "timezone"),
    "schedule-assign": (value) =>
      optionalShape(
        {
          kind: one("schedule-assign"),
          scheduleId: id,
          expectedVersion: uint,
          personId: id,
          nodeId: id,
          teamId: id,
          expiresAt: text,
          idempotencyKey: text,
        },
        ["kind", "scheduleId", "expectedVersion"],
      )(value) &&
      record(value) &&
      ["personId", "nodeId", "teamId"].filter((field) => Object.hasOwn(value, field)).length === 1,
    "schedule-unassign": optionalShape(
      {
        kind: one("schedule-unassign"),
        scheduleId: id,
        expectedVersion: uint,
        idempotencyKey: text,
      },
      ["kind", "scheduleId", "expectedVersion"],
    ),
    "schedule-enable": optionalShape({ kind: one("schedule-enable"), scheduleId: id, idempotencyKey: text }, [
      "kind",
      "scheduleId",
    ]),
    "schedule-update": (value) =>
      optionalShape(
        {
          kind: one("schedule-update"),
          scheduleId: id,
          name: text,
          mode: one("detect", "remediate"),
          everyMs: (item) => positiveInt(item) && Number(item) >= 60_000,
          cronExpression: text,
          timezone: text,
          agentId: id,
          mission: bodyText,
          reasoningEffort: nullable(one(...runtimeEffortValues)),
          fast: boolean,
          keepDays: positiveInt,
          keepMonthly: boolean,
          cwd: nullable(logicalPath),
          idempotencyKey: text,
        },
        ["kind", "scheduleId"],
      )(value) &&
      record(value) &&
      [
        "name",
        "mode",
        "everyMs",
        "cronExpression",
        "timezone",
        "agentId",
        "mission",
        "reasoningEffort",
        "fast",
        "keepDays",
        "keepMonthly",
        "cwd",
      ].some((field) => Object.hasOwn(value, field)) &&
      !(
        Object.hasOwn(value, "everyMs") &&
        (Object.hasOwn(value, "cronExpression") || Object.hasOwn(value, "timezone"))
      ) &&
      (!Object.hasOwn(value, "cronExpression") || Object.hasOwn(value, "timezone")),
    "schedule-delete": optionalShape(
      { kind: one("schedule-delete"), scheduleId: id, reason: text, idempotencyKey: text },
      ["kind", "scheduleId"],
    ),
    "schedule-disable": optionalShape({ kind: one("schedule-disable"), scheduleId: id, idempotencyKey: text }, [
      "kind",
      "scheduleId",
    ]),
    "schedule-run-now": optionalShape(
      {
        kind: one("schedule-run-now"),
        scheduleId: id,
        idempotencyKey: text,
        observedDefinitionRevision: uint,
        scheduledFor: isUtcTimestamp,
      },
      ["kind", "scheduleId"],
    ),
    "schedule-dispatch-link": (value) =>
      optionalShape(
        {
          kind: one("schedule-dispatch-link"),
          scheduleId: id,
          claimFence: id,
          dispatchId: id,
          runtimeSessionId: id,
          idempotencyKey: text,
        },
        ["kind", "scheduleId", "claimFence", "dispatchId", "runtimeSessionId"],
      )(value),
    "schedule-settle": (value) =>
      optionalShape(
        {
          kind: one("schedule-settle"),
          scheduleId: id,
          claimFence: id,
          outcome: one("succeeded", "failed", "unknown", "cancelled"),
          endedAt: isUtcTimestamp,
          detail: bodyText,
          idempotencyKey: text,
        },
        ["kind", "scheduleId", "claimFence", "outcome", "endedAt"],
      )(value),
    "schedule-missed": (value) =>
      optionalShape(
        {
          kind: one("schedule-missed"),
          scheduleId: id,
          from: isUtcTimestamp,
          to: isUtcTimestamp,
          count: positiveInt,
          reason: one("scheduler_unavailable", "single_flight"),
          observedDefinitionRevision: uint,
          idempotencyKey: text,
        },
        ["kind", "scheduleId", "from", "to", "count", "reason", "observedDefinitionRevision"],
      )(value),
  },
  scheduleAction: Check = (value) =>
    record(value) && typeof value.kind === "string" && !!scheduleActionShapes[value.kind]?.(value);
const runtimeEventType = one(
  "runtime_installation_observed",
  "runtime_dispatch_requested",
  "runtime_session_started",
  "runtime_session_provider_bound",
  "runtime_session_task_bound",
  "runtime_session_liveness_changed",
  "runtime_session_cancelled",
  "runtime_session_exited",
  "runtime_session_outcome_observed",
  "runtime_dispatch_outcome_unknown",
);
const runtimeDispatchContext = optionalShape(
  { role: nullable(text), taskId: nullable(id), executionId: nullable(id), launchGeneration: uint },
  ["role", "taskId", "executionId"],
);
const docChange = shape({ path: logicalPath, baseBlobSha256: nullable(sha64), policyId: text, candidate: descriptor });
const common = { schema: text, messageId: id } as const,
  reply = { ...common, inReplyTo: id } as const;
const schemas: Readonly<Record<string, FrameCheck>> = {
  // accessToken is validated separately below and deliberately excluded from the
  // closed-schema payload so the secret never enters generic shape validation.
  "fleet.edge.link.create/v1": shape({ ...common, repoId: id, repoIds: array(id) }),
  "fleet.node.unregister/v1": shape({
    ...common,
    repoId: id,
    request: optionalShape({ nodeId: id, confirm: boolean, force: boolean, operationId: text, expectedVersion: text }, [
      "nodeId",
    ]),
  }),
  "fleet.node.unregister.result/v1": requiredResponseShape({ ...reply, result: record }),
  "fleet.edge.link.created/v1": requiredResponseShape({
    ...reply,
    result: requiredResponseShape({
      ok: (value) => value === true,
      joinId: id,
      state: (value) => value === "pending",
      expiresAt: text,
      link: bodyText,
    }),
  }),
  "fleet.edge.join/v1": optionalShape(
    { ...common, joinId: id, inviteToken: text, recovery: optionalShape({ nodeId: id, credential: text }, ["nodeId"]) },
    ["schema", "messageId", "joinId"],
  ),
  "fleet.edge.join.status/v1": shape({ ...common, joinId: id }),
  // Pre-session recovery status stays strictly closed and credential-free.
  "fleet.edge.join.status.result/v1": optionalShape(
    {
      ...reply,
      joinId: id,
      state: (value) => (edgeJoinStateWords as readonly string[]).includes(String(value)),
      nodeId: id,
    },
    ["schema", "messageId", "inReplyTo", "joinId", "state"],
  ),
  "fleet.edge.join.result/v1": requiredResponseShape({
    ...reply,
    joinId: id,
    nodeId: id,
    personId: id,
    credential: text,
    repositories: array(
      responseShape(
        {
          repoId: id,
          harnessYaml: bodyText,
          originUrl: nullable(text),
          originAddress: nullable(text),
          originPushUrls: array(text, 16),
          defaultBranch: nullable(text),
          defaultBranchCommit: nullable(gitCommitSha),
        },
        ["repoId", "harnessYaml", "originUrl", "originPushUrls", "defaultBranch", "defaultBranchCommit"],
      ),
      64,
    ),
  }),
  "fleet.device.sessions.revoke/v1": shape(common),
  "fleet.device.sessions.revoked/v1": requiredResponseShape(reply),
  "fleet.device.login/v1": shape({ ...common, userCode: text, createdAt: uint, expiresAt: uint, pending: boolean }),
  "fleet.device.login.result/v1": requiredResponseShape(reply),
  "fleet.session.hello/v1": optionalShape(
    {
      ...common,
      protocolVersion: isContractVersion,
      nodeId: id,
      credential: text,
      buildCommit: nullable(gitCommitSha),
      capabilities: array(id, 64),
      runtimeInstances: array(
        shape({
          instanceId: text,
          kindId: text,
          models: array(text, 256),
          enabled: boolean,
        }),
        256,
      ),
    },
    ["schema", "messageId", "protocolVersion", "nodeId", "credential"],
  ),
  "fleet.session.ready/v1": responseShape(
    {
      ...reply,
      sessionId: id,
      maxFrameBytes: one(FLEET_FRAME_BYTES),
      chunkBytes: one(FLEET_CHUNK_BYTES),
      centerBuildCommit: nullable(gitCommitSha),
      versionWarning: text,
      loginAuthority: nullable(loginAuthority),
    },
    ["schema", "messageId", "inReplyTo", "sessionId", "maxFrameBytes", "chunkBytes"],
  ),
  "fleet.repo.metadata.get/v1": optionalShape(
    {
      ...common,
      repoId: id,
      executionCredential: text,
      executionId: nullable(id),
      includeGitMetadata: boolean,
      actionKind: (value) => typeof value === "string" && actionDeclarations.some((action) => action.kind === value),
      taskId: id,
      resumePosition: shape({ history: text, sequence: uint, revision: uint }),
    },
    ["schema", "messageId", "repoId"],
  ),
  "fleet.repo.metadata.result/v1": responseShape(
    {
      ...reply,
      personId: id,
      actionAllowed: nullable(boolean),
      repoId: id,
      baseLedgerSha: ledgerCut,
      writerEpoch: uint,
      replicationSequence: uint,
      originUrl: nullable(text),
      originAddress: nullable(text),
      originPushUrls: array(text, 16),
      defaultBranch: nullable(text),
      defaultBranchCommit: nullable(gitCommitSha),
      deliveryBundleSupported: boolean,
      lineage: requiredResponseShape({
        ledgerGeneration: uint,
        tipHash: nullable((value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value)),
        revision: uint,
        resumeAvailable: boolean,
      }),
    },
    [
      "schema",
      "messageId",
      "personId",
      "actionAllowed",
      "repoId",
      "baseLedgerSha",
      "writerEpoch",
      "replicationSequence",
      "originUrl",
      "originPushUrls",
      "defaultBranch",
      "defaultBranchCommit",
    ],
    // Retired static-assignment authority fields must remain rejected at the wire boundary.
    ["scope", "expiresAt"],
  ),
  "fleet.receipt.get/v1": shape({ ...common, repoId: id, opId: id }),
  "fleet.receipt.result/v1": requiredResponseShape({ ...reply, opId: id, receipt: record }),
  "fleet.disaster-backup.latest/v1": shape({ ...common, repoId: id }),
  "fleet.disaster-backup.latest.result/v1": requiredResponseShape({
    ...reply,
    repoId: id,
    manifest: shape({ sha256: sha64, size: uint }),
  }),
  "fleet.disaster-backup.read/v1": shape({ ...common, repoId: id, manifestSha256: sha64, sha256: sha64, offset: uint }),
  "fleet.disaster-backup.read.result/v1": requiredResponseShape({
    ...reply,
    repoId: id,
    sha256: sha64,
    offset: uint,
    size: uint,
    encoding: one("identity", "gzip"),
    dataBase64: disasterBackupData,
  }),
  "fleet.blob.get/v1": optionalShape(
    {
      ...common,
      repoId: id,
      sha256: sha64,
      offset: uint,
      length: (value) => positiveInt(value) && Number(value) <= FLEET_CHUNK_BYTES,
    },
    ["schema", "messageId", "repoId", "sha256"],
  ),
  "fleet.blob.get.result/v1": requiredResponseShape({
    ...reply,
    repoId: id,
    sha256: sha64,
    totalSize: uint,
    offset: uint,
    dataBase64: base64OrEmpty,
    eof: boolean,
  }),
  "fleet.upload.begin/v1": shape({ ...common, repoId: id, opId: id, content: blob }),
  "fleet.upload.ready/v1": requiredResponseShape({
    ...reply,
    uploadId: id,
    resumeOffset: uint,
    status: one("receiving", "already_staged"),
    replicationSequence: nullable(uint),
  }),
  "fleet.upload.chunk/v1": shape({ ...common, uploadId: id, opId: id, offset: uint, dataBase64: base64 }),
  "fleet.upload.finish/v1": shape({ ...common, uploadId: id, opId: id }),
  "fleet.upload.result/v1": requiredResponseShape({
    ...reply,
    status: one("staged", "already_staged"),
    descriptor,
    replicationSequence: nullable(uint),
  }),
  "fleet.doc.submit/v1": optionalShape(
    {
      ...common,
      opId: id,
      executionCredential: text,
      taskId: id,
      repoId: id,
      executionId: nullable(id),
      writerEpoch: uint,
      baseLedgerSha: ledgerCut,
      changes: array(docChange),
    },
    ["schema", "messageId", "opId", "repoId", "executionId", "writerEpoch", "baseLedgerSha", "changes"],
  ),
  "fleet.doc.result/v1": requiredResponseShape({
    ...reply,
    outcome: one("applied", "pending", "no_changes", "op_rejected", "indeterminate"),
    opId: text,
    revision: nullable(uint),
    replicationSequence: nullable(uint),
    code: nullable(text),
    receipt: record,
  }),
  "fleet.task.command/v1": optionalShape(
    {
      ...common,
      writerEpoch: uint,
      opId: id,
      repoId: id,
      taskId: nullable(id),
      action: taskAction,
      artifact: descriptor,
      deliveryBundle: descriptor,
      docChanges: nullable(array(docChange, 128)),
      mirrorBaseCut: nullable(mirrorBaseCutShape),
      executionCredential: text,
    },
    ["schema", "messageId", "writerEpoch", "opId", "repoId", "taskId", "action", "docChanges", "mirrorBaseCut"],
  ),
  "fleet.task.result/v1": responseShape(
    {
      ...reply,
      outcome: one("applied", "op_rejected"),
      opId: id,
      revision: nullable(uint),
      replicationSequence: nullable(uint),
      appliedCut: nullable(cut),
      code: nullable(text),
      receipt: nullable(record),
    },
    ["schema", "messageId", "inReplyTo", "outcome", "opId", "revision", "replicationSequence", "code", "receipt"],
    // Retired broker fields must remain rejected at the wire boundary.
    ["queuePosition", "lease"],
  ),
  "fleet.schedule.command/v1": shape({
    ...common,
    writerEpoch: uint,
    opId: id,
    repoId: id,
    scheduleId: id,
    action: scheduleAction,
  }),
  "fleet.schedule.result/v1": requiredResponseShape({
    ...reply,
    opId: id,
    outcome: one("applied", "pending", "no_changes", "op_rejected", "indeterminate"),
    revision: nullable(uint),
    replicationSequence: nullable(uint),
    code: nullable(text),
    receipt: record,
  }),
  "fleet.runtime.event/v1": shape({
    ...common,
    writerEpoch: uint,
    repoId: id,
    opId: id,
    eventType: runtimeEventType,
    payload: record,
    result: nullable(descriptor),
    dispatchContext: nullable(runtimeDispatchContext),
  }),
  "fleet.runtime.event.result/v1": requiredResponseShape({
    ...reply,
    replicationSequence: nullable(uint),
    event: nullable(record),
    receipt: record,
  }),
  "fleet.runtime.archive/v1": shape({ ...common, writerEpoch: uint, repoId: id, opId: id, archive: record }),
  "fleet.runtime.archive.result/v1": requiredResponseShape({
    ...reply,
    replicationSequence: nullable(uint),
    receipt: record,
  }),
  "fleet.operational.read/v1": shape({
    ...common,
    repoId: id,
    method: one(...fleetOperationalReadMethods),
    payload: record,
  }),
  "fleet.operational.read.result/v1": responseShape({ ...reply, result: record, versionWarning: text }, [
    "schema",
    "messageId",
    "inReplyTo",
    "result",
  ]),
  "fleet.transfer.begin/v1": shape({
    ...common,
    correlationId: id,
    direction: one("request", "response"),
    repoId: id,
    totalBytes: (value) => uint(value) && Number(value) > FLEET_FRAME_BYTES && Number(value) <= FLEET_UPLOAD_MAX_BYTES,
    sha256: sha64,
  }),
  "fleet.transfer.chunk/v1": shape({
    ...common,
    transferId: id,
    sequence: uint,
    offset: uint,
    dataBase64: (value) =>
      typeof value === "string" &&
      value.length > 0 &&
      Buffer.from(value, "base64").byteLength <= FLEET_TRANSFER_CHUNK_BYTES &&
      Buffer.from(value, "base64").toString("base64") === value,
  }),
  "fleet.transfer.end/v1": shape({ ...common, transferId: id, totalBytes: uint, sha256: sha64 }),
  "fleet.switchover.candidate.register/v1": optionalShape(
    {
      ...common,
      repoId: id,
      targetExternalUrl: text,
      targetLoginUrl: text,
      targetSpkiSha256: text,
      targetServername: text,
      targetLoginCertificate: bodyText,
      targetLoginServername: text,
    },
    ["schema", "messageId", "repoId", "targetExternalUrl", "targetLoginUrl", "targetSpkiSha256"],
  ),
  "fleet.switchover.candidate.register.result/v1": requiredResponseShape({
    ...reply,
    repoId: id,
    nodeId: text,
    registeredAt: text,
  }),
  "fleet.switchover.status/v1": optionalShape(
    {
      ...common,
      repoId: id,
      expectedTargetNodeId: text,
      waitForCut: shape({
        finalRevision: uint,
        tipHash: text,
        history: text,
        sequence: uint,
        timeoutMs: uint,
      }),
      requireSwitchoverAdmin: boolean,
      sourceCertificatePem: bodyText,
    },
    ["schema", "messageId", "repoId", "expectedTargetNodeId"],
  ),
  "fleet.switchover.status.result/v1": requiredResponseShape({
    ...reply,
    repoId: id,
    nodeId: text,
    mode: nullable(one("local", "remote-edge", "remote-proxy", "remote-center")),
    connected: boolean,
    syncFailureCode: nullable(text),
    availableDiskBytes: uint,
    writerEpoch: uint,
    cut: nullable(
      requiredResponseShape({
        repoId: id,
        revision: uint,
        tipHash: text,
        history: text,
        sequence: uint,
      }),
    ),
  }),
  "fleet.switchover.slots.stage/v1": shape({
    ...common,
    repoId: id,
    switchoverId: text,
    expectedTargetNodeId: text,
    batchIndex: uint,
    totalBatches: positiveInt,
    totalSlots: uint,
    slots: array(switchoverReplicationSlotShape, 512),
    cededProof: switchoverCededProofShape,
  }),
  "fleet.switchover.slots.stage.result/v1": requiredResponseShape({
    ...reply,
    repoId: id,
    switchoverId: text,
    batchIndex: uint,
    receivedSlots: uint,
  }),
  "fleet.switchover.activate/v1": optionalShape(
    {
      ...common,
      repoId: id,
      switchoverId: text,
      expectedTargetNodeId: text,
      expectedOldEpoch: positiveInt,
      newEpoch: positiveInt,
      frozenCut: shape({
        repoId: id,
        finalRevision: uint,
        tipHash: text,
        history: text,
        sequence: uint,
      }),
      sourceReplicationLogWindow: array(
        shape({
          sequence: uint,
          revision: uint,
          outcomeOpId: nullable(text),
          writerJson: nullable(bodyText),
        }),
        4096,
      ),
      retentionWindowCommits: uint,
      replicationSlots: array(switchoverReplicationSlotShape, 1024),
      stagedSlotCount: uint,
      stagedSlotsDigest: sha64,
      cededProof: switchoverCededProofShape,
      targetExternalUrl: text,
      targetLoginUrl: text,
    },
    [
      "schema",
      "messageId",
      "repoId",
      "switchoverId",
      "expectedTargetNodeId",
      "expectedOldEpoch",
      "newEpoch",
      "frozenCut",
      "sourceReplicationLogWindow",
      "retentionWindowCommits",
      "cededProof",
    ],
  ),
  "fleet.switchover.activate.result/v1": requiredResponseShape({
    ...reply,
    activation: requiredResponseShape({
      switchoverId: text,
      repoId: id,
      oldEpoch: positiveInt,
      newEpoch: positiveInt,
      finalRevision: uint,
      tipHash: text,
      replicationHistory: text,
      replicationSequence: uint,
      retainedLogMinSequence: uint,
      retainedLogRowCount: uint,
      promotedAt: text,
    }),
  }),
  "fleet.switchover.invalidate/v1": shape({
    ...common,
    repoId: id,
    switchoverId: text,
    expectedTargetNodeId: text,
    cededEpoch: positiveInt,
    cededProof: switchoverCededProofShape,
  }),
  "fleet.switchover.invalidate.result/v1": requiredResponseShape({
    ...reply,
    targetNeverActivated: boolean,
    targetInvalidated: boolean,
    observedTargetEpoch: uint,
  }),
  "fleet.error/v1": responseShape(
    {
      ...reply,
      code: text,
      message: bodyText,
      retryable: (value) => typeof value === "boolean",
      resumeOffset: nullable(uint),
      centerMoved: requiredResponseShape({ newExternalUrl: text, newLoginUrl: text, newEpoch: uint, spkiSha256: text }),
    },
    ["schema", "messageId", "inReplyTo", "code", "message", "retryable", "resumeOffset"],
  ),
};
function validateFleetFrame(value: unknown, inbound: boolean): FleetFrameV1 {
  const payload = record(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "accessToken" && key !== "humanClientId"))
    : value;
  const taskActionIssue =
    record(payload) && payload.schema === "fleet.task.command/v1" && record(payload.action)
      ? fleetTaskActionIssue(payload.action)
      : null;
  if (
    !record(value) ||
    (value.accessToken !== undefined && !accessToken(value.accessToken)) ||
    (["fleet.edge.join/v1", "fleet.edge.join.status/v1"].includes(String(value.schema)) &&
      typeof value.accessToken !== "string") ||
    (value.humanClientId !== undefined &&
      (typeof value.humanClientId !== "string" || value.humanClientId.length === 0)) ||
    typeof value.schema !== "string" ||
    !schemas[value.schema]?.(payload, inbound)
  )
    throw new FleetContractError(
      `Fleet frame violates closed schema ${record(value) ? String(value.schema) : "unknown"}` +
        (taskActionIssue === null ? "" : `: ${taskActionIssue}`),
    );
  if (
    record(value) &&
    [
      "fleet.doc.result/v1",
      "fleet.task.result/v1",
      "fleet.schedule.result/v1",
      "fleet.runtime.event.result/v1",
      "fleet.runtime.archive.result/v1",
    ].includes(value.schema)
  ) {
    const outcome =
      record(value.receipt) && typeof value.receipt.outcome === "string" ? value.receipt.outcome : value.outcome;
    const applied = outcome === "applied";
    if ((applied && typeof value.replicationSequence !== "number") || (!applied && value.replicationSequence !== null))
      throw new FleetContractError("Fleet write result replicationSequence does not match outcome");
  }
  return value as FleetFrameV1;
}
export function parseFleetFrame(input: string | unknown): FleetFrameV1 {
  if (typeof input === "string" && Buffer.byteLength(input) > FLEET_FRAME_BYTES)
    throw new FleetContractError("Fleet frame exceeds 98304 bytes");
  let value: unknown;
  try {
    value = typeof input === "string" ? JSON.parse(input) : input;
  } catch {
    throw new FleetContractError("Fleet frame is not valid JSON");
  }
  const parsed = validateFleetFrame(value, true);
  if (Buffer.byteLength(JSON.stringify(value)) > FLEET_FRAME_BYTES)
    throw new FleetContractError("Fleet frame exceeds 98304 bytes");
  return parsed;
}
export function serializeFleetFrame(value: unknown): string {
  const frame = validateFleetFrame(value, false);
  const encoded = JSON.stringify(frame);
  if (Buffer.byteLength(encoded) > FLEET_FRAME_BYTES) throw new FleetContractError("Fleet frame exceeds 98304 bytes");
  return `${encoded}\n`;
}

/** Serializes one validated logical frame before it is encoded as transfer envelopes. */
export function serializeFleetTransferPayload(value: FleetFrameV1): Buffer {
  const payload = Buffer.from(JSON.stringify(validateFleetFrame(value, false)));
  if (payload.byteLength > FLEET_UPLOAD_MAX_BYTES)
    throw new FleetContractError("Fleet transfer payload exceeds 64 MiB");
  return payload;
}
/** Counts JSON UTF-8 bytes without materializing the complete string or buffer. */
export function measureFleetTransferPayload(value: FleetFrameV1): number {
  const frame = validateFleetFrame(value, false),
    active = new Set<object>();
  const stringBytes = (text: string): number => {
    let bytes = 2;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (
        code === 0x22 ||
        code === 0x5c ||
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
      )
        bytes += 2;
      else if (
        code < 0x20 ||
        (code >= 0xd800 &&
          code <= 0xdfff &&
          !(code <= 0xdbff && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff))
      )
        bytes += 6;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        index += 1;
      } else if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else bytes += 3;
    }
    return bytes;
  };
  const count = (item: unknown): number => {
    if (item === null) return 4;
    if (typeof item === "string") return stringBytes(item);
    if (typeof item === "boolean") return item ? 4 : 5;
    if (typeof item === "number") return Number.isFinite(item) ? Buffer.byteLength(String(item)) : 4;
    if (Array.isArray(item)) {
      if (active.has(item)) throw new FleetContractError("Fleet transfer payload contains a cycle");
      active.add(item);
      const size = 2 + item.reduce((sum, entry, index) => sum + (index === 0 ? 0 : 1) + count(entry), 0);
      active.delete(item);
      return size;
    }
    if (typeof item === "object") {
      if (active.has(item)) throw new FleetContractError("Fleet transfer payload contains a cycle");
      active.add(item);
      const entries = Object.entries(item).filter(([, entry]) => entry !== undefined);
      const size =
        2 +
        entries.reduce(
          (sum, [key, entry], index) => sum + (index === 0 ? 0 : 1) + stringBytes(key) + 1 + count(entry),
          0,
        );
      active.delete(item);
      return size;
    }
    throw new FleetContractError("Fleet transfer payload contains a non-JSON value");
  };
  return count(frame);
}
export function parseFleetTransferPayload(input: Uint8Array): FleetFrameV1 {
  if (input.byteLength <= FLEET_FRAME_BYTES || input.byteLength > FLEET_UPLOAD_MAX_BYTES)
    throw new FleetContractError("Fleet transfer payload size is outside the permitted range");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
  } catch {
    throw new FleetContractError("Fleet transfer payload is not valid UTF-8 JSON");
  }
  return validateFleetFrame(value, true);
}
