import { readFleetLeasesAsync } from "@harness-anything/application/queries";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { PgProjectionReadSession } from "@harness-anything/storage/pg/read-only";
import { authorizeTaskScopedRepositoryRead } from "../host-action-authorization.ts";
import { readRepositoryCollaboration } from "@harness-anything/application/internal/queries/collaborator-reads.ts";
import { decodeAuthorizationResource } from "@harness-anything/kernel";
import {
  FLEET_RECENT_DISPATCH_LIMIT,
  FLEET_RECENT_TASK_LIMIT,
  FLEET_RECENT_EVENT_LIMIT,
  fleetEventSummary,
  type FleetNodeActivity,
  type FleetRecentTask,
  type FleetRecentDispatch,
} from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import { CENTER_NODE_ID, writeSourceNodeId } from "@harness-anything/kernel/internal/domain/write-source.ts";
import type * as AccessStatus from "@harness-anything/kernel/internal/domain/access-status.ts";
import type { FleetNodeSessionStatus } from "./node-session-status.ts";
import type { FleetReplicaStatus } from "./center-types.ts";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { runtimeErrorCode } from "../../runtime-engine/runtime-spawn-errors.ts";
import type { RepoCell, RepoCellBinding } from "../repo-cell-types.ts";
import { daemonBuildStamp } from "../build-identity.ts";
import type { IdentityCenterAuthority } from "../transport/auth-context.ts";
import type { DaemonTaskSnapshotListResult } from "../protocol/daemon-protocol-results.ts";

/**
 * 协作页舰队拓扑的只读聚合(task_8ce646d94):一次 typed read 回答「舰队有哪些节点、
 * 通道什么状态、每个节点在做什么、内部什么状态、最近发生了什么」。
 *
 * 事实边界(不推断、不编造):
 * - 中心节点是保留 id `center`(台账里只有边缘节点有 nodeId);中心自身事实来自
 *   daemon 进程(daemonId/build/startedAt);
 * - 边缘节点集 = 中心副本账本出现过的 nodeId ∪ 当前持有任务租约的 nodeId,两者都是
 *   daemon 既有事实;
 * - 通道/副本状态直接投影 `FleetTlsCenter.status().replicas`(centerRevision/ack/
 *   lag/delivery),保留 null;
 * - 在做什么 = 该节点当前租约的任务行 + 这些任务的 dispatch 行(daemon 既有读面);
 * - 事件来源由 canonical envelope 与运行时会话投影提供。
 * - 在线来自中心复制 socket,build 来自认证 hello,最近失败来自中心 transport 最新行;
 *   edge 内部 watch/pull/退避没有安全来源,显式 unavailable,不由 ACK 或 runtime 推断。
 *
 * 该查询只读,不占租约、不写事件;权限由 fleet-overview-read Policy action 与 viewer binding 控制。
 */

/** 单个字段的诚实三态:有值 / 无权限(带原因) / 未提供(带原因)。 */
export type FleetFieldState =
  | { readonly kind: "value"; readonly text: string }
  | { readonly kind: "redacted"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** 台账里中心的保留节点 id;真实 nodeId 来自 fleet admission,不会与之冲突。 */
export const FLEET_CENTER_NODE_ID = CENTER_NODE_ID;

export interface FleetCenterFact {
  readonly daemonId: string;
  readonly startedAt: string;
  readonly version: string;
  readonly commitSha: string | null;
}

/** 任务租约事实(来自 repo.tasks.list 的快照行,daemon 侧已按 viewer 裁剪)。 */
export interface FleetLeaseFact {
  readonly taskId: string;
  readonly title: string | null;
  readonly coordinationStatus: string;
  readonly leasePhase: string | null;
  readonly leaseExpiresAt: string | null;
  readonly personId: string | null;
  /** daemon 写侧 executor id(`runtime-session:<id>`);无执行会话为 null。 */
  readonly executorId: string | null;
  /** lease 来源节点;中心本机通道为 FLEET_CENTER_NODE_ID,无节点通道为 null。 */
  readonly nodeId: string | null;
}

/** 派工事实(来自 repo.task.dispatches 的行)。 */
export interface FleetDispatchFact {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly runtimeSessionId: string;
  readonly agentId: string | null;
  readonly agentName: string | null;
  readonly startedAt: string;
  readonly status: string;
  readonly lastObservedAt?: string | null;
  readonly cancelRequestedAt?: string | null;
}

/** canonical 事件摘要(来自 observe.tail kind=events 的条目)。 */
export interface FleetCanonicalEventFact {
  readonly eventId: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly workspaceRevision: number;
  readonly taskId: string | null;
  readonly personId?: string | null;
  readonly source?: unknown;
  readonly nodeId?: string | null;
  /** Fallback for indirect sources with no projected node. */
  readonly executorId: string | null;
  readonly title: string | null;
}

export type FleetLeaseReads =
  | { readonly ok: true; readonly leases: readonly FleetLeaseFact[]; readonly dispatches: readonly FleetDispatchFact[] }
  | { readonly ok: false; readonly code: string };

export interface FleetOverviewInput {
  readonly repoId: string;
  readonly mode: string;
  readonly members?: readonly { readonly personId: string }[];
  readonly modeUnavailable?: string;
  readonly generatedAt: string;
  readonly center: FleetCenterFact;
  /** 本 repo 的副本状态行(空数组 = 中心没有 fleet listener 或尚无边缘同步过)。 */
  readonly replicas: readonly FleetReplicaStatus[];
  readonly nodeSessions: readonly FleetNodeSessionStatus[];
  readonly leaseReads: FleetLeaseReads;
  readonly events: readonly FleetCanonicalEventFact[];
  readonly nodeActivity?: readonly FleetNodeActivity[];
  /** Identity 节点登记的 owner personId;查询失败按节点给 unavailable 原因。 */
  readonly nodeOwners: ReadonlyMap<string, FleetFieldState>;
  /** projection sourceRevision;读面拿不到时为 null(事件尾部仍带自己的 revision)。 */
  readonly centerRevision: number | null;
  readonly versionWarning?: FleetOverviewResult["versionWarning"];
}

export interface FleetTaskLeaseRow {
  readonly taskId: string;
  readonly title: string | null;
  readonly coordinationStatus: string;
  readonly phase: string | null;
  readonly expiresAt: string | null;
  readonly personId: string | null;
  readonly runtimeSessionId: string | null;
  readonly dispatchId: string | null;
  readonly agentId: string | null;
  readonly agentLabel: string | null;
  readonly startedAt: string | null;
  readonly dispatchStatus: string | null;
  readonly lastObservedAt?: string | null;
  readonly runningForMs?: number;
  readonly idleForMs?: number;
  readonly cancelRequestedAt?: string | null;
}

type RedactableRows<T> = readonly T[] | { readonly redacted: string };

export interface FleetNodeRow {
  readonly nodeId: string;
  readonly role: "center" | "edge";
  readonly owner: FleetFieldState;
  readonly build: FleetFieldState;
  readonly online: FleetFieldState;
  readonly leases: RedactableRows<FleetTaskLeaseRow>;
  readonly recentTasks?: RedactableRows<FleetRecentTask>;
  readonly recentDispatches?: RedactableRows<FleetRecentDispatch>;
  readonly recentEvents?: RedactableRows<FleetEventRow>;
  readonly replica:
    | (Pick<
        FleetReplicaStatus,
        | "viewId"
        | "centerRevision"
        | "centerSequence"
        | "ackRevision"
        | "ackSequence"
        | "ackedAt"
        | "lagRevisions"
        | "lagCommits"
        | "lagMs"
        | "connected"
        | "delivery"
        | "syncFailure"
      > & { readonly repoId: string })
    | null;
  /** 中心侧唯一同步原因(中心本地写入 / 无副本行 / 断开 / 快照 / 追赶 / 已同步 / 失败);
   * 机器码由 GUI 翻译,不在 GUI 推断。 */
  readonly replicaReason: string;
  readonly watch: FleetFieldState;
  readonly lastFailure: FleetFieldState;
  /** Active leases whose cancel was recorded and whose slot is still held. Absent when leases are redacted. */
  readonly pendingCancelCount?: number;
}

export interface FleetLinkRow {
  readonly nodeId: string;
  readonly state: AccessStatus.FleetLinkState;
  readonly delivery: string | null;
  readonly lagRevisions: number | null;
  readonly lagMs: number | null;
  readonly ackedAt: string | null;
  readonly centerRevision: number | null;
}

export interface FleetEventRow {
  readonly eventId: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly workspaceRevision: number;
  readonly taskId: string | null;
  readonly title: string | null;
  readonly nodeId: string;
  readonly personId?: string | null;
}

export interface FleetOverviewResult {
  readonly schema: "daemon.fleet-overview/v1";
  readonly ok: true;
  readonly repoId: string;
  readonly mode: string;
  readonly effectiveMode?: "local" | "center" | "edge";
  readonly generatedAt: string;
  readonly center: {
    readonly nodeId: typeof FLEET_CENTER_NODE_ID;
    readonly daemonId: string;
    readonly startedAt: string;
    readonly version: string;
    readonly commitSha: string | null;
  };
  readonly centerRevision: number | null;
  readonly nodes: readonly FleetNodeRow[];
  readonly links: readonly FleetLinkRow[];
  readonly events: readonly FleetEventRow[];
  readonly versionWarning?: {
    readonly centerBuildCommit: string;
    readonly localBuildCommit: string;
    readonly upgradeCommand: "ha edge upgrade";
  };
  /** 事件归属语义与读面限制的显式声明(渲染时如实展示,不隐含)。 */
  readonly notes: readonly string[];
  readonly warnings: readonly string[];
}

const WATCH_REASON = "edge-sync-internals-not-exposed",
  CENTER_REPLICA_REASON = "center-local-writer",
  REPLICA_ROW_MISSING_REASON = "replica-row-missing",
  REPLICA_DISCONNECTED_REASON = "replica-disconnected",
  REPLICA_SNAPSHOT_REASON = "replica-snapshot-required",
  REPLICA_LAGGING_REASON = "replica-catching-up",
  REPLICA_CURRENT_REASON = "replica-current";

/** 授权类错误码 → 字段 redacted;其余错误原样抛出(fail-closed,不吞)。 */
export async function authorizedOrThrow<T>(
  read: () => Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string }> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    const code = runtimeErrorCode(error);
    if (code !== null && (code === "authorization_denied" || code === "insufficient_scope")) {
      return { ok: false, code };
    }
    throw error;
  }
}

export function buildFleetOverview(input: FleetOverviewInput): FleetOverviewResult {
  const nodeIds = new Set<string>([FLEET_CENTER_NODE_ID]);
  const leasesByNode = new Map<string, FleetLeaseFact[]>();
  if (input.leaseReads.ok)
    for (const lease of input.leaseReads.leases) {
      if (lease.nodeId === null) continue;
      nodeIds.add(lease.nodeId);
      const list = leasesByNode.get(lease.nodeId) ?? [];
      list.push(lease);
      leasesByNode.set(lease.nodeId, list);
    }
  const sessionByNode = new Map(input.nodeSessions.map((row) => [row.nodeId, row]));
  for (const session of input.nodeSessions) if (session.lastRepoId === input.repoId) nodeIds.add(session.nodeId);
  const replicaByNode = new Map<string, FleetReplicaStatus>();
  for (const replica of input.replicas) {
    nodeIds.add(replica.nodeId);
    // 节点只会对它正在拉取的 view 推进 ack,所以最近一次 ack 的行就是活跃 view;冻结在
    // 旧 ack 上的行属于退役 view(回收发生在该 view 下一次 ACK 落地时),全部行仍逐条出现在 links。
    const existing = replicaByNode.get(replica.nodeId);
    if (existing === undefined || moreRecentlyAcked(replica, existing)) replicaByNode.set(replica.nodeId, replica);
  }
  const dispatchByTask = new Map<string, FleetDispatchFact>();
  if (input.leaseReads.ok)
    for (const dispatch of input.leaseReads.dispatches) {
      const existing = dispatchByTask.get(dispatch.taskId);
      if (existing === undefined || dispatch.startedAt > existing.startedAt)
        dispatchByTask.set(dispatch.taskId, dispatch);
    }

  const activityByNode = new Map(input.nodeActivity?.map((activity) => [activity.nodeId, activity]));
  const nodes: FleetNodeRow[] = [...nodeIds].sort(compareNodeIds).map((nodeId) => {
    const isCenter = nodeId === FLEET_CENTER_NODE_ID,
      replica = isCenter ? null : (replicaByNode.get(nodeId) ?? null),
      session = sessionByNode.get(nodeId),
      activity = activityByNode.get(nodeId),
      redaction = input.leaseReads.ok ? null : { redacted: input.leaseReads.code },
      leases = input.leaseReads.ok
        ? leaseRows(leasesByNode.get(nodeId) ?? [], dispatchByTask, input.generatedAt)
        : { redacted: input.leaseReads.code };
    return {
      nodeId,
      role: isCenter ? "center" : "edge",
      owner: isCenter
        ? { kind: "value", text: "daemon" }
        : (input.nodeOwners.get(nodeId) ?? { kind: "unavailable", reason: "node-registry-not-queried" }),
      build: isCenter
        ? { kind: "value", text: `${input.center.version} @ ${input.center.commitSha ?? "unknown"}` }
        : session?.buildCommit
          ? {
              kind: "value",
              text: `${session.buildCommit}${input.center.commitSha !== null && session.buildCommit !== input.center.commitSha ? " (build skew, compatible)" : ""}`,
            }
          : { kind: "unavailable", reason: "no-edge-build-observed" },
      online: isCenter
        ? { kind: "value", text: "running" }
        : session === undefined
          ? { kind: "unavailable", reason: "no-center-session-observation" }
          : {
              kind: "value",
              text: session.connected
                ? "connected"
                : `disconnected; lastOnlineAt=${session.lastOnlineAt ?? "unavailable (no-replication-session-observed)"}`,
            },
      leases,
      ...(Array.isArray(leases)
        ? { pendingCancelCount: leases.filter((lease) => typeof lease.cancelRequestedAt === "string").length }
        : {}),
      recentTasks: redaction ?? activity?.recentTasks.slice(0, FLEET_RECENT_TASK_LIMIT) ?? [],
      recentDispatches: redaction ?? activity?.recentDispatches.slice(0, FLEET_RECENT_DISPATCH_LIMIT) ?? [],
      recentEvents:
        redaction ??
        activity?.recentEvents.slice(0, FLEET_RECENT_EVENT_LIMIT).map((event) => ({
          eventId: event.eventId,
          type: event.type,
          occurredAt: event.occurredAt,
          workspaceRevision: event.workspaceRevision,
          taskId: event.taskId,
          title: event.title,
          personId: event.personId,
          nodeId,
        })) ??
        [],
      replica: replica === null ? null : projectReplica(replica),
      replicaReason: isCenter
        ? CENTER_REPLICA_REASON
        : replica === null
          ? REPLICA_ROW_MISSING_REASON
          : replicaReasonOf(replica),
      watch: isCenter
        ? { kind: "value", text: "local canonical writer" }
        : replica?.activity == null
          ? { kind: "unavailable", reason: WATCH_REASON }
          : {
              kind: "value",
              text: `center phase=${replica.activity.phase} since=${replica.activity.since} lastProgressAt=${replica.activity.lastProgressAt}${replica.activity.bytesSent === null ? "" : ` bytesSent=${replica.activity.bytesSent}/${replica.activity.totalBytes}`}${replica.activity.objectsSent === null || replica.activity.objectsSent === undefined ? "" : ` objectsSent=${replica.activity.objectsSent}/${replica.activity.totalObjects}`}${replica.activity.queuePosition === null ? "" : ` queuePosition=${replica.activity.queuePosition} estimatedWait=${replica.activity.estimatedWaitMs === null ? "unavailable (no completed backup sample)" : `${replica.activity.estimatedWaitMs}ms`}`}; edge watch unavailable (${WATCH_REASON})`,
            },
      lastFailure:
        session?.lastFailure == null
          ? { kind: "unavailable", reason: "no-session-failure-observed" }
          : {
              kind: "value",
              text: `${session.lastFailure.code} @ ${session.lastFailure.at}: ${session.lastFailure.message}`,
            },
    };
  });

  const links: FleetLinkRow[] = input.replicas
    .slice()
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId) || left.viewId.localeCompare(right.viewId))
    .map((replica) => ({
      nodeId: replica.nodeId,
      state:
        replica.delivery === "current" && replica.lagRevisions === 0
          ? "fresh"
          : replica.ackRevision === null || replica.delivery === "snapshot_required"
            ? "unsynced"
            : "lag",
      delivery: replica.delivery,
      lagRevisions: replica.lagRevisions,
      lagMs: replica.lagMs,
      ackedAt: replica.ackedAt,
      centerRevision: replica.centerRevision,
    }));

  return {
    schema: "daemon.fleet-overview/v1",
    ok: true,
    repoId: input.repoId,
    mode: input.mode,
    ...(input.mode === "local" && (input.members !== undefined || nodes.some(({ role }) => role === "edge"))
      ? readRepositoryCollaboration({
          mode: "local",
          members: input.members ?? [],
          nodes: nodes.map(({ role }) => ({ kind: role })),
        })
      : {}),
    generatedAt: input.generatedAt,
    center: {
      nodeId: FLEET_CENTER_NODE_ID,
      daemonId: input.center.daemonId,
      startedAt: input.center.startedAt,
      version: input.center.version,
      commitSha: input.center.commitSha,
    },
    centerRevision: input.centerRevision,
    nodes,
    links,
    events: fleetEventRows(input.events, leasesByNode, dispatchByTask),
    ...(input.versionWarning === undefined ? {} : { versionWarning: input.versionWarning }),
    // notes 是稳定机器码(key=value),人话解释归 GUI i18n;daemon 不内嵌单语言文案。
    notes: [
      "events-attribution=event-source",
      "edge-online=center-replication-session",
      "sync-internals=center-sender-phase",
    ],
    warnings: [
      ...(input.modeUnavailable === undefined ? [] : [input.modeUnavailable]),
      ...new Set(
        [...input.nodeOwners.values()]
          .filter((state) => state.kind === "unavailable")
          .map((state) => `node-owner-registry-unavailable: ${(state as { readonly reason: string }).reason}`),
      ),
    ],
  };
}

function compareNodeIds(left: string, right: string): number {
  return Number(left !== FLEET_CENTER_NODE_ID) - Number(right !== FLEET_CENTER_NODE_ID) || left.localeCompare(right);
}

/** 节点级摘要的活跃 view 判据:最近一次 ack 更新(ISO 时间可比,空 = 从未 ack);
 * 同时 ack 时取 ackRevision 更高的一行,保证确定性。 */
function moreRecentlyAcked(candidate: FleetReplicaStatus, existing: FleetReplicaStatus): boolean {
  const candidateAck = candidate.ackedAt ?? "",
    existingAck = existing.ackedAt ?? "";
  return (
    candidateAck > existingAck ||
    (candidateAck === existingAck && (candidate.ackRevision ?? -1) > (existing.ackRevision ?? -1))
  );
}

function leaseRows(
  leases: readonly FleetLeaseFact[],
  dispatchByTask: ReadonlyMap<string, FleetDispatchFact>,
  generatedAt: string,
): readonly FleetTaskLeaseRow[] {
  const nowMs = Date.parse(generatedAt);
  return leases.map((lease) => {
    const dispatch = dispatchByTask.get(lease.taskId) ?? null,
      startedMs = dispatch?.startedAt === undefined ? Number.NaN : Date.parse(dispatch.startedAt),
      observedMs =
        dispatch?.lastObservedAt === undefined || dispatch.lastObservedAt === null
          ? Number.NaN
          : Date.parse(dispatch.lastObservedAt);
    return {
      taskId: lease.taskId,
      title: lease.title,
      coordinationStatus: lease.coordinationStatus,
      phase: lease.leasePhase,
      expiresAt: lease.leaseExpiresAt,
      personId: lease.personId,
      runtimeSessionId:
        lease.executorId !== null && lease.executorId.startsWith("runtime-session:")
          ? lease.executorId.slice("runtime-session:".length)
          : null,
      dispatchId: dispatch?.dispatchId ?? null,
      agentId: dispatch?.agentId ?? null,
      agentLabel: dispatch?.agentName ?? null,
      startedAt: dispatch?.startedAt ?? null,
      dispatchStatus: dispatch?.status ?? null,
      ...(dispatch?.lastObservedAt === undefined ? {} : { lastObservedAt: dispatch.lastObservedAt }),
      ...(Number.isFinite(nowMs) && Number.isFinite(startedMs) ? { runningForMs: Math.max(0, nowMs - startedMs) } : {}),
      ...(Number.isFinite(nowMs) && Number.isFinite(observedMs) ? { idleForMs: Math.max(0, nowMs - observedMs) } : {}),
      ...(dispatch?.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: dispatch.cancelRequestedAt }),
    };
  });
}

function projectReplica(replica: FleetReplicaStatus): NonNullable<FleetNodeRow["replica"]> {
  return {
    repoId: replica.repoId,
    viewId: replica.viewId,
    centerRevision: replica.centerRevision,
    centerSequence: replica.centerSequence,
    ackRevision: replica.ackRevision,
    ackSequence: replica.ackSequence,
    ackedAt: replica.ackedAt,
    lagRevisions: replica.lagRevisions,
    lagCommits: replica.lagCommits,
    lagMs: replica.lagMs,
    connected: replica.connected,
    delivery: replica.delivery,
    syncFailure: replica.syncFailure,
  };
}

/**
 * The center is the sole authority for why a replica is behind.  These codes are
 * deliberately derived from the center's status row here, once, so the GUI and
 * CLI consume the same explanation instead of inferring it from lag numbers.
 */
function replicaReasonOf(replica: FleetReplicaStatus): string {
  if (replica.syncFailure !== null) return `sync-failure:${replica.syncFailure.code}`;
  if (!replica.connected) return REPLICA_DISCONNECTED_REASON;
  if (replica.delivery === "snapshot_required" || replica.ackRevision === null) return REPLICA_SNAPSHOT_REASON;
  if (replica.delivery === "delta" || replica.lagRevisions > 0) return REPLICA_LAGGING_REASON;
  return REPLICA_CURRENT_REASON;
}

function fleetEventRows(
  events: readonly FleetCanonicalEventFact[],
  leasesByNode: ReadonlyMap<string, readonly FleetLeaseFact[]>,
  dispatchByTask: ReadonlyMap<string, FleetDispatchFact>,
): readonly FleetEventRow[] {
  const nodeOfTask = new Map<string, string>();
  for (const [nodeId, leases] of leasesByNode) for (const lease of leases) nodeOfTask.set(lease.taskId, nodeId);
  const taskOfSession = new Map<string, string>();
  for (const dispatch of dispatchByTask.values()) taskOfSession.set(dispatch.runtimeSessionId, dispatch.taskId);
  const nodeOf = (event: FleetCanonicalEventFact): string => {
    if (event.taskId !== null && nodeOfTask.has(event.taskId)) return nodeOfTask.get(event.taskId)!;
    if (event.executorId !== null) {
      const session = event.executorId.startsWith("runtime-session:")
        ? event.executorId.slice("runtime-session:".length)
        : event.executorId;
      const task = taskOfSession.get(session);
      if (task !== undefined && nodeOfTask.has(task)) return nodeOfTask.get(task)!;
    }
    return FLEET_CENTER_NODE_ID;
  };
  return events.map((event) => ({
    eventId: event.eventId,
    type: event.type,
    occurredAt: event.occurredAt,
    workspaceRevision: event.workspaceRevision,
    taskId: event.taskId,
    title: event.title,
    nodeId: writeSourceNodeId(event.source) ?? event.nodeId ?? nodeOf(event),
    personId: event.personId ?? null,
  }));
}

/** Daemon-side exit check for the fleet overview read (parseDaemonReadResult). */
export function validateFleetOverview(value: unknown): readonly string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return ["fleet overview must be an object"];
  const errors: string[] = [],
    row = value as Record<string, unknown>;
  if (row.schema !== "daemon.fleet-overview/v1") errors.push("schema must be daemon.fleet-overview/v1");
  if (row.ok !== true) errors.push("ok must be true");
  for (const field of ["repoId", "mode", "generatedAt"] as const)
    if (typeof row[field] !== "string") errors.push(`${field} must be a string`);
  if (row.effectiveMode !== undefined && !["local", "center", "edge"].includes(String(row.effectiveMode)))
    errors.push("effectiveMode must be local, center or edge");
  const center = row.center;
  if (center === null || typeof center !== "object" || Array.isArray(center)) errors.push("center must be an object");
  else {
    const centerRow = center as Record<string, unknown>;
    if (centerRow.nodeId !== FLEET_CENTER_NODE_ID) errors.push("center.nodeId must be the reserved center id");
    for (const field of ["daemonId", "startedAt", "version"] as const)
      if (typeof centerRow[field] !== "string") errors.push(`center.${field} must be a string`);
    if (centerRow.commitSha !== null && typeof centerRow.commitSha !== "string")
      errors.push("center.commitSha must be a string or null");
  }
  if (row.centerRevision !== null && typeof row.centerRevision !== "number")
    errors.push("centerRevision must be a number or null");
  if (row.versionWarning !== undefined) {
    if (row.versionWarning === null || typeof row.versionWarning !== "object" || Array.isArray(row.versionWarning))
      errors.push("versionWarning must be an object when present");
    else {
      const warning = row.versionWarning as Record<string, unknown>;
      if (typeof warning.centerBuildCommit !== "string")
        errors.push("versionWarning.centerBuildCommit must be a string");
      if (typeof warning.localBuildCommit !== "string") errors.push("versionWarning.localBuildCommit must be a string");
      if (warning.upgradeCommand !== "ha edge upgrade")
        errors.push("versionWarning.upgradeCommand must be ha edge upgrade");
    }
  }
  for (const field of ["nodes", "links", "events", "notes", "warnings"] as const) {
    if (!Array.isArray(row[field])) errors.push(`${field} must be an array`);
  }
  if (Array.isArray(row.nodes))
    for (const [index, node] of row.nodes.entries()) errors.push(...validateNodeRow(node, `nodes[${index}]`));
  if (Array.isArray(row.links))
    for (const [index, link] of row.links.entries()) {
      const entry = link as Record<string, unknown>;
      if (typeof entry.nodeId !== "string") errors.push(`links[${index}].nodeId must be a string`);
      if (!["fresh", "lag", "unsynced"].includes(String(entry.state)))
        errors.push(`links[${index}].state must be a known link state`);
    }
  if (Array.isArray(row.events))
    for (const [index, event] of row.events.entries()) errors.push(...fleetEventRowErrors(event, `events[${index}]`));
  return errors;
}

function validateNodeRow(node: unknown, at: string): readonly string[] {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return [`${at} must be an object`];
  const errors: string[] = [],
    row = node as Record<string, unknown>;
  if (typeof row.nodeId !== "string") errors.push(`${at}.nodeId must be a string`);
  if (row.role !== "center" && row.role !== "edge") errors.push(`${at}.role must be center or edge`);
  for (const field of ["owner", "build", "online", "watch", "lastFailure"] as const)
    errors.push(...validateFieldState(row[field], `${at}.${field}`));
  if (typeof row.replicaReason !== "string") errors.push(`${at}.replicaReason must be a string`);
  if (
    row.pendingCancelCount !== undefined &&
    (typeof row.pendingCancelCount !== "number" ||
      !Number.isSafeInteger(row.pendingCancelCount) ||
      row.pendingCancelCount < 0)
  )
    errors.push(`${at}.pendingCancelCount must be a non-negative integer`);
  if (Array.isArray(row.leases)) {
    for (const [index, lease] of row.leases.entries()) {
      const entry = lease as Record<string, unknown>;
      if (typeof entry.taskId !== "string") errors.push(`${at}.leases[${index}].taskId must be a string`);
      for (const field of ["runningForMs", "idleForMs"] as const) {
        const value = entry[field];
        if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0))
          errors.push(`${at}.leases[${index}].${field} must be a non-negative integer`);
      }
    }
  } else if (
    row.leases === null ||
    typeof row.leases !== "object" ||
    typeof (row.leases as Record<string, unknown>).redacted !== "string"
  )
    errors.push(`${at}.leases must be an array or a redaction object`);
  const redacted = fieldRecord(row.leases)?.redacted;
  for (const [field, limit, check] of [
    ["recentTasks", FLEET_RECENT_TASK_LIMIT, validateRecentTaskRow],
    ["recentDispatches", FLEET_RECENT_DISPATCH_LIMIT, validateRecentDispatchRow],
    ["recentEvents", FLEET_RECENT_EVENT_LIMIT, fleetEventRowErrors],
  ] as const) {
    const value = row[field];
    if (value === undefined) continue;
    if (typeof redacted === "string") {
      if (fieldRecord(value)?.redacted !== redacted) errors.push(`${at}.${field} must match the lease redaction`);
    } else if (!Array.isArray(value) || value.length > limit)
      errors.push(`${at}.${field} must be an array of at most ${limit} rows`);
    else for (const [index, entry] of value.entries()) errors.push(...check(entry, `${at}.${field}[${index}]`));
  }
  const replica = row.replica;
  if (replica !== null) {
    if (replica === undefined || typeof replica !== "object" || Array.isArray(replica))
      errors.push(`${at}.replica must be an object or null`);
    else {
      const entry = replica as Record<string, unknown>;
      for (const field of ["viewId", "repoId", "delivery"] as const)
        if (typeof entry[field] !== "string") errors.push(`${at}.replica.${field} must be a string`);
      for (const field of ["centerRevision", "lagRevisions"] as const)
        if (typeof entry[field] !== "number") errors.push(`${at}.replica.${field} must be a number`);
      const failure = entry.syncFailure;
      if (
        failure !== null &&
        (failure === undefined ||
          typeof failure !== "object" ||
          Array.isArray(failure) ||
          typeof (failure as Record<string, unknown>).code !== "string" ||
          typeof (failure as Record<string, unknown>).message !== "string")
      )
        errors.push(`${at}.replica.syncFailure must be a failure object or null`);
    }
  }
  return errors;
}

function fieldRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function fleetRowFieldErrors(
  value: unknown,
  at: string,
  required: readonly string[],
  nullable: readonly string[],
): string[] {
  const row = fieldRecord(value);
  if (row === null) return [`${at} must be an object`];
  return [
    ...required.filter((field) => typeof row[field] !== "string").map((field) => `${at}.${field} must be a string`),
    ...nullable
      .filter((field) => row[field] !== null && typeof row[field] !== "string")
      .map((field) => `${at}.${field} must be a string or null`),
  ];
}

function validateRecentTaskRow(value: unknown, at: string): string[] {
  return fleetRowFieldErrors(value, at, ["taskId", "coordinationStatus", "updatedAt"], ["title", "personId"]);
}

function validateRecentDispatchRow(value: unknown, at: string): string[] {
  return fleetRowFieldErrors(
    value,
    at,
    ["dispatchId", "runtimeSessionId", "status", "startedAt"],
    ["taskId", "taskTitle", "agentId", "agentLabel", "personId"],
  );
}

function fleetEventRowErrors(value: unknown, at: string): string[] {
  const errors = fleetRowFieldErrors(value, at, ["eventId", "type", "occurredAt", "nodeId"], []),
    row = fieldRecord(value);
  if (row === null) return errors;
  if (typeof row.workspaceRevision !== "number") errors.push(`${at}.workspaceRevision must be a number`);
  if (row.personId != null && typeof row.personId !== "string") errors.push(`${at}.personId must be a string or null`);
  return errors;
}

function validateFieldState(state: unknown, at: string): readonly string[] {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return [`${at} must be a field state`];
  const row = state as Record<string, unknown>;
  if (row.kind !== "value" && row.kind !== "redacted" && row.kind !== "unavailable")
    return [`${at}.kind must be value, redacted or unavailable`];
  if (row.kind === "value" && typeof row.text !== "string") return [`${at}.text must be a string`];
  if (row.kind !== "value" && typeof row.reason !== "string") return [`${at}.reason must be a string`];
  return [];
}

const EVENT_PAGE_LIMIT = daemonProtocolFleetPolicy.defaultValue.fleet.overviewEventPageLimit;
const NODE_OWNER_LOOKUP_CONCURRENCY = 8;

function createConcurrencyLimiter(maxConcurrent: number): <T>(task: () => Promise<T>) => Promise<T> {
  const slots = Math.max(1, maxConcurrent);
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < slots) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else active -= 1;
    }
  };
}

/** Host 侧装配:把 daemon 既有事实源(副本账本、任务租约投影、派工行、canonical 事件尾部、
 * Identity 节点登记、daemon build)聚成一次 overview 读。全部子读只读且走 viewer binding。 */
export async function readFleetOverviewFromHost(input: {
  readonly repoId: string;
  readonly mode: string;
  readonly cell: RepoCell;
  readonly binding: RepoCellBinding;
  readonly signal?: AbortSignal;
  readonly fleetReplicas: readonly FleetReplicaStatus[];
  readonly nodeSessions: readonly FleetNodeSessionStatus[];
  readonly authorizationCenter: IdentityCenterAuthority;
  readonly now: string;
  readonly userRoot: string;
  readonly daemon: { readonly daemonId: string; readonly startedAt: string };
  readonly versionWarning?: FleetOverviewResult["versionWarning"];
}): Promise<FleetOverviewResult> {
  const leaseFacts = async (projection?: PgProjectionReadSession) => {
    const page = {
      status: "active",
      statusSource: "raw",
      leaseOnly: true,
      limit: daemonProtocolFleetPolicy.defaultValue.fleet.overviewLeasePageLimit,
    } as const;
    if (projection) return readFleetLeasesAsync(projection, page, lookupOwner);
    if (input.cell.readFleetLeases) return input.cell.readFleetLeases(page, input.binding, input.signal);
    // Narrow adapters expose only the public list and dispatch operations.
    const rows: DaemonTaskSnapshotListResult["rows"][number][] = [];
    let cursor: string | undefined;
    do {
      const result = await input.cell.read(
        "repo.tasks.list",
        { ...page, ...(cursor === undefined ? {} : { cursor }) },
        input.binding,
        input.signal,
      );
      rows.push(...result.rows);
      cursor = result.page?.nextCursor ?? undefined;
    } while (cursor !== undefined);
    const leases: FleetLeaseFact[] = [];
    for (const row of rows) {
      const lease = row.snapshot.lease;
      if (lease === null || lease === undefined) continue;
      const nodeId = writeSourceNodeId(lease.source);
      leases.push({
        taskId: row.taskId,
        title: row.snapshot.task?.title ?? null,
        coordinationStatus: String(row.coordinationStatus),
        leasePhase: lease.phase,
        leaseExpiresAt: lease.expiresAt,
        personId: lease.actor.principal.personId,
        executorId: lease.actor.executor?.id ?? null,
        nodeId,
      });
    }
    const taskIds = [...new Set(leases.map((lease) => lease.taskId))];
    const dispatches: FleetDispatchFact[] = [];
    for (let offset = 0; offset < taskIds.length; offset += 500) {
      // This intermediate DTO stays inside the daemon and is projected to shallow
      // facts below. A transport page budget would reject prose that is never sent.
      const read = await input.cell.read(
        "repo.task.dispatches",
        // One current dispatch per lease task: the fleet view never renders the task's dispatch
        // history, so a long-running task must not make this read linear in that history.
        { taskIds: taskIds.slice(offset, offset + 500), latestOnly: true },
        input.binding,
        input.signal,
      );
      dispatches.push(
        ...read.dispatches.map((row) => ({
          dispatchId: row.dispatchId,
          taskId: row.taskId,
          runtimeSessionId: row.runtimeSessionId,
          agentId: row.agentId ?? null,
          agentName: row.agentName ?? null,
          startedAt: row.startedAt,
          status: row.status,
          ...(row.lastObservedAt === undefined ? {} : { lastObservedAt: row.lastObservedAt }),
          ...(row.lifecycle?.cancelRequestedAt === undefined
            ? {}
            : { cancelRequestedAt: row.lifecycle.cancelRequestedAt }),
        })),
      );
    }
    return { leases, dispatches };
  };
  const loadDirectory = async () => {
    const { provider, accessToken } = await input.authorizationCenter();
    return {
      readNode: (nodeId: string) => provider.readNode(accessToken, nodeId),
      readGrants: () => provider.readGrants(accessToken),
    };
  };
  let directoryPromise: ReturnType<typeof loadDirectory> | undefined;
  const readDirectory = () => (directoryPromise ??= loadDirectory());
  const ownerOf = async (nodeId: string): Promise<{ readonly owner: FleetFieldState; readonly retired: boolean }> => {
    try {
      const directory = await readDirectory(),
        node = await directory.readNode(nodeId),
        personId = node?.state === "active" && node.revocation === "complete" ? node.personId : null;
      return { owner: { kind: "value", text: personId ?? "not-in-registry" }, retired: node?.state === "removed" };
    } catch (error) {
      // Identity 是外部登记服务:查不到 owner 时该节点字段显式 unavailable(带原因),
      // 不吞错也不让整个拓扑读失败——失败作为字段状态与 warning 显式浮出。
      return {
        owner: {
          kind: "unavailable",
          reason: runtimeErrorCode(error) ?? (error instanceof Error ? error.message : String(error)),
        },
        retired: false,
      };
    }
  };
  const replicaNodeIds = input.fleetReplicas.map((replica) => replica.nodeId),
    sessionNodeIds = input.nodeSessions.filter((s) => s.lastRepoId === input.repoId).map((s) => s.nodeId),
    limitOwnerLookup = createConcurrencyLimiter(NODE_OWNER_LOOKUP_CONCURRENCY),
    owners = new Map<string, ReturnType<typeof ownerOf>>();
  // Start each lookup as soon as a replica, session or visible lease identifies the node.
  function lookupOwner(nodeId: string) {
    if (nodeId !== FLEET_CENTER_NODE_ID && !owners.has(nodeId) && !input.signal?.aborted)
      owners.set(
        nodeId,
        limitOwnerLookup(() => ownerOf(nodeId)),
      );
  }
  for (const id of [...replicaNodeIds, ...sessionNodeIds]) lookupOwner(id);
  // Overlap repository authorization with opening the projection. No lease query runs before admission.
  const admission =
    input.binding.identityAuthorization && input.mode !== "remote-edge"
      ? authorizedOrThrow(() =>
          authorizeTaskScopedRepositoryRead({
            kind: "repository-read",
            repoId: input.repoId,
            cell: input.cell,
            binding: input.binding,
            target: null,
            signal: input.signal,
          }),
        )
      : Promise.resolve({ ok: true } as const);
  const [, overview] = await Promise.all([
    admission,
    input.cell.withFleetProjection ? input.cell.withFleetProjection(atCut, input.signal) : atCut(),
  ]);
  return overview;

  async function atCut(projection?: PgProjectionReadSession): Promise<FleetOverviewResult> {
    const allowed = await admission,
      leaseFactsResult = allowed.ok ? await authorizedOrThrow(() => leaseFacts(projection)) : allowed;
    const leaseNodes = new Set<string>(
      leaseFactsResult.ok
        ? leaseFactsResult.value.leases.flatMap((lease) => (lease.nodeId === null ? [] : [lease.nodeId]))
        : [],
    );
    const edgeNodeIds = new Set(
      [...replicaNodeIds, ...leaseNodes, ...sessionNodeIds].filter((nodeId) => nodeId !== FLEET_CENTER_NODE_ID),
    );
    for (const id of edgeNodeIds) lookupOwner(id);
    const nodeOwners = new Map<string, FleetFieldState>(),
      retiredNodes = new Set<string>();
    for (const nodeId of edgeNodeIds) {
      const outcome = await owners.get(nodeId);
      if (outcome === undefined) continue;
      nodeOwners.set(nodeId, outcome.owner);
      if (outcome.retired) retiredNodes.add(nodeId);
    }
    const readMembers = async () => {
      try {
        const directory = await readDirectory();
        const grants = await directory.readGrants();
        return {
          members: grants.flatMap((grant) => {
            const resource = decodeAuthorizationResource(grant.resource);
            return resource.kind !== "fleet" && resource.repoId === input.repoId
              ? grant.userIds.map((personId) => ({ personId }))
              : [];
          }),
        };
      } catch (error) {
        return {
          modeUnavailable: `repository-mode-unavailable=${runtimeErrorCode(error) ?? "authorization_metadata_unavailable"}`,
        };
      }
    };
    const { members, modeUnavailable } =
      !input.signal?.aborted && input.mode === "local" && [...edgeNodeIds].every((nodeId) => retiredNodes.has(nodeId))
        ? await readMembers()
        : {};
    const fleetNodeIds = leaseFactsResult.ok
      ? [FLEET_CENTER_NODE_ID, ...[...edgeNodeIds].filter((id) => !retiredNodes.has(id))]
      : undefined;
    const tail = projection
      ? await fleetTail(projection, fleetNodeIds)
      : await input.cell.observeTail(
          {
            kind: "events",
            direction: "history",
            fields: "fleet",
            ...(fleetNodeIds === undefined ? {} : { fleetNodeIds }),
          },
          { daemonId: input.daemon.daemonId, userRoot: input.userRoot },
          input.binding,
          input.signal,
        );
    input.signal?.throwIfAborted();
    const eventFacts = (tail.status === "unavailable" ? [] : tail.items).slice(-EVENT_PAGE_LIMIT).map((item) => {
      const row = item as Readonly<Record<string, unknown>>,
        actor = row.actor as { readonly executor?: { readonly id?: string } } | undefined;
      return { ...fleetEventSummary(row), executorId: actor?.executor?.id ?? null };
    });
    return buildFleetOverview({
      repoId: input.repoId,
      mode: input.mode,
      ...(members === undefined ? {} : { members }),
      ...(modeUnavailable === undefined ? {} : { modeUnavailable }),
      generatedAt: input.now,
      center: {
        daemonId: input.daemon.daemonId,
        startedAt: input.daemon.startedAt,
        version: process.env.npm_package_version ?? "0.0.0",
        commitSha: daemonBuildStamp().commit,
      },
      nodeSessions: input.nodeSessions.filter((session) => !retiredNodes.has(session.nodeId)),
      replicas: input.fleetReplicas.filter((replica) => !retiredNodes.has(replica.nodeId)),
      leaseReads: leaseFactsResult.ok
        ? {
            ok: true,
            ...leaseFactsResult.value,
            leases: leaseFactsResult.value.leases.filter(
              (lease) => lease.nodeId === null || !retiredNodes.has(lease.nodeId),
            ),
          }
        : { ok: false, code: leaseFactsResult.code },
      events: eventFacts,
      ...(tail.fleetActivity === undefined ? {} : { nodeActivity: tail.fleetActivity }),
      ...(input.versionWarning === undefined ? {} : { versionWarning: input.versionWarning }),
      nodeOwners,
      centerRevision:
        "sourceRevision" in tail ? tail.sourceRevision : (input.cell.statusCuts()?.ledgerRevision ?? null),
    });
  }
}

// Match observe.tail's history window and ascending result order, selecting only the rendered suffix.
async function fleetTail(projection: PgProjectionReadSession, fleetNodeIds?: readonly string[]) {
  const cut = await projection.readCut(),
    page = await projection.readEventSummaries(
      Math.max(0, cut.watermark - storageReadPolicy.defaultValue.pageSizes.standard),
      EVENT_PAGE_LIMIT,
      fleetNodeIds === undefined ? "fleet" : { fleetNodeIds },
      cut.watermark + 1,
      "desc",
    );
  return { ...page, items: page.events };
}
