import { randomUUID } from "node:crypto";
import { type TaskProjection } from "@harness-anything/kernel";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import { currentExecutionArrangement } from "@harness-anything/kernel/internal/domain/task-execution-arrangement.ts";
import { runtimeKindForId } from "../runtime-engine/runtime-inventory.ts";
import { runtimeExecutionLifetimeMs } from "./runtime-execution-credential.ts";
import {
  buildContinuationIdentityKey,
  buildQueuedSteerContinuationPrompt,
  continuationIdentityMatches,
  queuedSteerTargetRefusalReason,
} from "./runtime-queued-steer.ts";
import { evaluateSafeContinuation } from "./runtime-continuation-safety.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";

const TERMINAL_OR_FROZEN_TASK_STATUSES = new Set(["submitted", "in_review", "done", "cancelled", "archived"]);
const QUEUED_STEER_LINEAGE_PATTERN = /^queued-steer:(dispatch_[a-f0-9]+):/u;
const RESUME_DOWNGRADE_ERROR_CODES = new Set(["runtime_resume_failed", "runtime_dispatch_not_resumable"]);

export interface RemoteQueuedSteerTrigger {
  readonly taskId: string;
  readonly previousDispatchId: string | null;
  readonly previousRuntimeSessionId: string | null;
  readonly previousKindId: string | null;
  readonly previousProviderSessionId: string | null;
  readonly previousAgentId: string | null;
  readonly previousRole: string | null;
  readonly previousInstanceId: string | null;
  readonly previousModel: string | null;
  readonly previousPermissionMode: string | null;
  readonly previousMcpPolicy: string | null;
  readonly previousFinalText: string | null;
}

export interface RemoteQueuedSteerInboxPublisher {
  readonly publishInboxEvent: (
    type: "inbox_item_claimed" | "inbox_item_completed" | "inbox_item_failed" | "inbox_item_dropped_stale",
    payload: Readonly<Record<string, unknown>>,
    opId: string,
  ) => Promise<void>;
}

function resolveRemoteLineage(
  projection: Pick<TaskProjection, "readRuntimeDispatchById">,
  trigger: RemoteQueuedSteerTrigger,
): { readonly rootDispatchId: string; readonly dispatchIds: ReadonlySet<string> } {
  const dispatchIds = new Set<string>();
  let rootDispatchId = trigger.previousDispatchId ?? trigger.taskId;
  const queue: string[] = trigger.previousDispatchId ? [trigger.previousDispatchId] : [];
  let steps = 0;
  while (queue.length > 0 && steps < 32) {
    const currentId = queue.shift()!;
    if (dispatchIds.has(currentId)) continue;
    dispatchIds.add(currentId);
    rootDispatchId = currentId;
    steps += 1;
    const row = projection.readRuntimeDispatchById?.(currentId);
    if (!row) continue;
    const resumedFrom = row.event.payload.resumedFromDispatchId;
    if (typeof resumedFrom === "string" && resumedFrom.length > 0 && !dispatchIds.has(resumedFrom))
      queue.push(resumedFrom);
    const dispatchKey = row.event.payload.dispatchKey;
    if (typeof dispatchKey === "string") {
      const match = QUEUED_STEER_LINEAGE_PATTERN.exec(dispatchKey);
      if (match?.[1] && !dispatchIds.has(match[1])) queue.push(match[1]);
    }
  }
  return { rootDispatchId, dispatchIds };
}

function matchesRemoteSteer(
  item: InboxItem,
  trigger: RemoteQueuedSteerTrigger,
  lineage: { readonly dispatchIds: ReadonlySet<string> },
): boolean {
  if (item.source !== "runtime_steer" || item.lane === "interrupt") return false;
  if (item.sourceRef.startsWith("dispatch/")) {
    const targetDispatchId = item.sourceRef.slice("dispatch/".length);
    if (!lineage.dispatchIds.has(targetDispatchId)) return false;
  }
  if (item.agentId !== null && trigger.previousAgentId !== item.agentId) return false;
  return true;
}

function collectPendingRemoteSteers(
  projection: Pick<TaskProjection, "readInbox">,
  inboxId: string,
  trigger: RemoteQueuedSteerTrigger,
  lineage: { readonly dispatchIds: ReadonlySet<string> },
  maxItems = 50,
): readonly InboxItem[] {
  const matched: InboxItem[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
    const read = projection.readInbox({
      by: "queue",
      status: "pending",
      consumerKind: "unattended_dispatch",
      inboxId,
      limit: 50,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    if (read.status !== "ready") break;
    for (const item of read.items) {
      if (matchesRemoteSteer(item, trigger, lineage)) {
        matched.push(item);
        if (matched.length >= maxItems) return matched;
      }
    }
    if (read.nextCursor === null || read.items.length === 0) break;
    cursor = read.nextCursor;
  }
  return matched;
}

function errorCodeOf(error: unknown, fallback: string): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : fallback;
}

/**
 * Edge-side consumer for Center-written `task:<id>` queued steers.
 * Verifies node ownership (`targetNodeId === localNodeId`), claims pending steers on Center via
 * `inbox_item_claimed`, spawns at most 1 continuation turn locally on the owning Edge, and settles
 * claimed steers on Center via `inbox_item_completed` / `inbox_item_failed`.
 */
export type RemoteQueuedSteerProjection = Pick<
  TaskProjection,
  | "read"
  | "readInbox"
  | "readRuntimeDispatch"
  | "readRuntimeDispatchById"
  | "readRuntimeDispatchesByTaskIds"
  | "readLatestRuntimeDispatchesByTaskIds"
  | "readRuntimeSession"
>;

export async function consumeRemoteQueuedSteersOnEdge(input: {
  readonly nodeId: string;
  readonly now: () => string;
  readonly inFlight: Set<string>;
  readonly isTaskActiveLocally: (taskId: string) => boolean;
  readonly syncReplica?: () => Promise<void>;
  readonly readProjection: <T>(read: (projection: RemoteQueuedSteerProjection) => T) => Promise<T> | T;
  readonly readBlob?: (sha256: string) => Uint8Array | null;
  readonly publisher: RemoteQueuedSteerInboxPublisher;
  readonly spawnLocalContinuation: (
    payload: JsonObject,
    options: { readonly recoveryRequested: boolean },
  ) => Promise<JsonObject>;
  readonly trigger: RemoteQueuedSteerTrigger;
}): Promise<{
  readonly spawnedDispatchId: string;
  readonly consumedItemIds: readonly string[];
  readonly degraded: boolean;
  readonly targetNodeId: string;
} | null> {
  const { trigger } = input;
  if (
    queuedSteerTargetRefusalReason({
      role: trigger.previousRole,
      permissionMode: trigger.previousPermissionMode,
    }) !== null
  )
    return null;

  const inboxId = `task:${trigger.taskId}`;
  if (input.inFlight.has(inboxId) || input.isTaskActiveLocally(trigger.taskId)) return null;

  input.inFlight.add(inboxId);
  const claimId = `edge-steer-${input.nodeId}-${randomUUID().slice(0, 12)}`;
  let claimedItems: { readonly item: InboxItem; readonly prompt: string }[] = [];

  try {
    if (input.syncReplica) await input.syncReplica();
    if (input.isTaskActiveLocally(trigger.taskId)) return null;

    const inspected = await input.readProjection((projection) => {
      const task = projection.read(trigger.taskId).snapshot.task;
      if (!task || TERMINAL_OR_FROZEN_TASK_STATUSES.has(task.status)) return { kind: "terminal" as const };
      const latest = projection.readLatestRuntimeDispatchesByTaskIds([trigger.taskId])[0] ?? null;
      if (
        latest &&
        (typeof latest.source !== "object" || latest.source.kind !== "node" || latest.source.nodeId !== input.nodeId)
      ) {
        return { kind: "other_node" as const };
      }
      const lineage = resolveRemoteLineage(projection, trigger);
      const pending = collectPendingRemoteSteers(projection, inboxId, trigger, lineage);
      if (pending.length === 0) return { kind: "empty" as const };
      const snapshot = projection.read(trigger.taskId).snapshot;
      const arrangement = currentExecutionArrangement(snapshot);
      const arrangementAgentId = arrangement?.agentId ?? null;
      const effectiveAgentId = arrangementAgentId ?? trigger.previousAgentId ?? null;
      const kind = trigger.previousKindId ? runtimeKindForId(trigger.previousKindId) : null;
      const previousIdentity = buildContinuationIdentityKey({
        employeeId: trigger.previousAgentId ?? trigger.previousInstanceId,
        taskId: trigger.taskId,
        dispatchLineage: lineage.rootDispatchId,
      });
      const nextIdentity = buildContinuationIdentityKey({
        employeeId: effectiveAgentId ?? trigger.previousInstanceId,
        taskId: trigger.taskId,
        dispatchLineage: lineage.rootDispatchId,
      });
      const continuationSafety = evaluateSafeContinuation(projection, {
        taskId: trigger.taskId,
        requestedAgentId: effectiveAgentId,
        previousAgentId: trigger.previousAgentId,
        dispatchLineageMatches: continuationIdentityMatches(previousIdentity, nextIdentity),
        previousDispatchId: trigger.previousDispatchId,
        previousRuntimeSessionId: trigger.previousRuntimeSessionId,
        previousKindId: trigger.previousKindId,
        previousProviderSessionId: trigger.previousProviderSessionId,
        runtimeSupportsResume: kind?.steerSupported === true,
        previousFinalText: trigger.previousFinalText,
        now: input.now(),
      });
      const canInPlaceResume = Boolean(
        continuationSafety.allowProviderResume &&
          continuationIdentityMatches(previousIdentity, nextIdentity) &&
          trigger.previousProviderSessionId &&
          trigger.previousDispatchId &&
          kind?.steerSupported === true,
      );
      const items = pending.map((item) => {
        const sha = item.requiredBlobSha256s[0];
        const blob = sha ? (input.readBlob?.(sha) ?? null) : null;
        return { item, prompt: blob ? Buffer.from(blob).toString("utf8") : item.summary };
      });
      return {
        kind: "ready" as const,
        lineage,
        effectiveAgentId,
        arrangementId: arrangement?.id,
        continuationSafety,
        canInPlaceResume,
        items,
      };
    });

    if (inspected.kind !== "ready") return null;

    const claimedAt = input.now();
    const leaseUntil = new Date(Date.parse(claimedAt) + runtimeExecutionLifetimeMs).toISOString();
    for (const entry of inspected.items) {
      await input.publisher.publishInboxEvent(
        "inbox_item_claimed",
        { inboxId, itemId: entry.item.itemId, claimId, claimedAt, leaseUntil },
        `inbox-claim-${claimId}-${entry.item.itemId}`,
      );
    }
    claimedItems = [...inspected.items];

    const lineageDispatchKey = `queued-steer:${inspected.lineage.rootDispatchId}:${claimId}`;
    const buildFreshPayload = (prompt: string, suffix = ""): JsonObject => ({
      taskId: trigger.taskId,
      prompt,
      dispatchKey: suffix ? `${lineageDispatchKey}:${suffix}` : lineageDispatchKey,
      ...(inspected.effectiveAgentId ? { agentId: inspected.effectiveAgentId } : {}),
      ...(inspected.arrangementId ? { arrangementId: inspected.arrangementId } : {}),
      ...(!inspected.effectiveAgentId && trigger.previousInstanceId
        ? { runtimeInstanceId: trigger.previousInstanceId }
        : {}),
      ...(trigger.previousModel ? { model: trigger.previousModel } : {}),
      ...(trigger.previousPermissionMode ? { permissionMode: trigger.previousPermissionMode } : {}),
      ...(trigger.previousMcpPolicy ? { mcpPolicy: trigger.previousMcpPolicy } : {}),
    });

    let degraded = !inspected.canInPlaceResume;
    let spawned: JsonObject;
    if (inspected.canInPlaceResume) {
      const resumePrompt = buildQueuedSteerContinuationPrompt({
        taskId: trigger.taskId,
        items: claimedItems,
        previousTurnSummary: trigger.previousFinalText,
        degradedFreshTurn: false,
      });
      const resumePayload: JsonObject = {
        dispatchId: trigger.previousDispatchId!,
        taskId: trigger.taskId,
        prompt: resumePrompt,
        dispatchKey: lineageDispatchKey,
        ...(inspected.effectiveAgentId ? { agentId: inspected.effectiveAgentId } : {}),
        ...(inspected.arrangementId ? { arrangementId: inspected.arrangementId } : {}),
      };
      const attemptResume = async (): Promise<
        | { readonly resumed: JsonObject; readonly downgradeReasonCode: null }
        | { readonly resumed: null; readonly downgradeReasonCode: string }
      > => {
        try {
          return {
            resumed: await input.spawnLocalContinuation(resumePayload, { recoveryRequested: false }),
            downgradeReasonCode: null,
          };
        } catch (resumeError) {
          const code = errorCodeOf(resumeError, "runtime_resume_failed");
          if (!RESUME_DOWNGRADE_ERROR_CODES.has(code)) throw resumeError;
          return { resumed: null, downgradeReasonCode: code };
        }
      };
      const resumeAttempt = await attemptResume();
      if (resumeAttempt.resumed !== null) {
        spawned = resumeAttempt.resumed;
      } else {
        degraded = true;
        const freshPrompt = buildQueuedSteerContinuationPrompt({
          taskId: trigger.taskId,
          items: claimedItems,
          previousTurnSummary: trigger.previousFinalText,
          degradedFreshTurn: true,
        });
        spawned = await input.spawnLocalContinuation(buildFreshPayload(freshPrompt, "fresh-fallback"), {
          recoveryRequested: true,
        });
      }
    } else {
      const freshPrompt = buildQueuedSteerContinuationPrompt({
        taskId: trigger.taskId,
        items: claimedItems,
        previousTurnSummary: trigger.previousFinalText,
        degradedFreshTurn: true,
        ...(inspected.continuationSafety.handoffPacket
          ? {
              handoffPacketText: inspected.continuationSafety.handoffPacket.text,
              handoffPacketDigest: inspected.continuationSafety.handoffPacket.digest,
            }
          : {}),
        ...(inspected.continuationSafety.poisonedBranchSummary
          ? { poisonedBranchSummary: inspected.continuationSafety.poisonedBranchSummary }
          : {}),
      });
      spawned = await input.spawnLocalContinuation(buildFreshPayload(freshPrompt), { recoveryRequested: true });
    }

    const spawnedDispatchId = typeof spawned.dispatchId === "string" ? spawned.dispatchId : null;
    const completedAt = input.now();
    for (const { item } of claimedItems) {
      await input.publisher.publishInboxEvent(
        "inbox_item_completed",
        { inboxId, itemId: item.itemId, claimId, dispatchId: spawnedDispatchId, completedAt },
        `inbox-complete-${claimId}-${item.itemId}`,
      );
    }

    return {
      spawnedDispatchId: spawnedDispatchId ?? "",
      consumedItemIds: claimedItems.map(({ item }) => item.itemId),
      degraded,
      targetNodeId: input.nodeId,
    };
  } catch (error) {
    if (claimedItems.length > 0) {
      const reasonCode = errorCodeOf(error, "edge_queued_steer_spawn_failed");
      const failedAt = input.now();
      for (const { item } of claimedItems) {
        await input.publisher
          .publishInboxEvent(
            "inbox_item_failed",
            { inboxId, itemId: item.itemId, claimId, reasonCode, failedAt },
            `inbox-fail-${claimId}-${item.itemId}`,
          )
          .catch(() => undefined);
      }
    }
    throw error;
  } finally {
    input.inFlight.delete(inboxId);
  }
}

/**
 * Bounded O(pending) discovery of stopped Edge-owned tasks with pending `runtime_steer` items
 * so an Edge node wakes tasks steered after their previous turn already settled.
 */
export function discoverStoppedEdgeQueuedSteerTriggers(
  projection: Pick<
    TaskProjection,
    "readInbox" | "read" | "readLatestRuntimeDispatchesByTaskIds" | "readRuntimeSession"
  >,
  nodeId: string,
  isTaskActiveLocally: (taskId: string) => boolean,
): readonly RemoteQueuedSteerTrigger[] {
  const queue = projection.readInbox({
    by: "queue",
    status: "pending",
    consumerKind: "unattended_dispatch",
    limit: 50,
  });
  if (queue.status !== "ready" || queue.items.length === 0) return [];
  const candidateTaskIds = new Set<string>();
  for (const item of queue.items) {
    if (
      item.source === "runtime_steer" &&
      item.lane !== "interrupt" &&
      item.taskId &&
      item.inboxId === `task:${item.taskId}`
    ) {
      if (!isTaskActiveLocally(item.taskId)) candidateTaskIds.add(item.taskId);
    }
  }
  if (candidateTaskIds.size === 0) return [];
  const dispatches = projection.readLatestRuntimeDispatchesByTaskIds([...candidateTaskIds]);
  const triggers: RemoteQueuedSteerTrigger[] = [];
  for (const dispatch of dispatches) {
    const taskId = dispatch.payload.taskId;
    if (!taskId) continue;
    if (typeof dispatch.source !== "object" || dispatch.source.kind !== "node" || dispatch.source.nodeId !== nodeId) {
      continue;
    }
    const task = projection.read(taskId).snapshot.task;
    if (!task || TERMINAL_OR_FROZEN_TASK_STATUSES.has(task.status)) continue;
    const session = projection.readRuntimeSession(dispatch.payload.runtimeSessionId);
    if (session && session.outcome === null) continue;
    if (
      queuedSteerTargetRefusalReason({
        role: dispatch.payload.role ?? null,
        permissionMode: dispatch.payload.launchedPermissionMode ?? null,
      }) !== null
    )
      continue;
    triggers.push({
      taskId,
      previousDispatchId: dispatch.payload.dispatchId,
      previousRuntimeSessionId: dispatch.payload.runtimeSessionId,
      previousKindId: dispatch.payload.kindId,
      previousProviderSessionId: session?.providerSessionId ?? dispatch.payload.resumeProviderSessionId ?? null,
      previousAgentId: dispatch.payload.agentId ?? null,
      previousRole: dispatch.payload.role ?? null,
      previousInstanceId: dispatch.payload.instanceId,
      previousModel: dispatch.payload.definitionSnapshot.model ?? null,
      previousPermissionMode: dispatch.payload.launchedPermissionMode ?? null,
      previousMcpPolicy: dispatch.payload.definitionSnapshot.mcpPolicy ?? null,
      previousFinalText: null,
    });
  }
  return triggers;
}

/**
 * Edge runtime bridge wiring local spawner inspection, replica catchup, Center inbox writes,
 * and local continuation spawn for Center-written `task:<id>` queued steers.
 */
export function createFleetEdgeQueuedSteerBridge(input: {
  readonly now: () => string;
  readonly getNodeId: () => string;
  readonly listActiveRuntimeSessions: () => readonly { readonly runtimeSessionId: string }[];
  readonly syncReplica: () => Promise<void>;
  readonly readProjection: <T>(read: (projection: RemoteQueuedSteerProjection) => T) => Promise<T>;
  readonly readBlob: (sha256: string) => Uint8Array | null;
  readonly publishInboxEvent: RemoteQueuedSteerInboxPublisher["publishInboxEvent"];
  readonly spawnLocalContinuation: (
    payload: JsonObject,
    options: { readonly recoveryRequested: boolean },
  ) => Promise<JsonObject>;
}) {
  const inFlight = new Set<string>();
  const activeTaskIds = async (): Promise<ReadonlySet<string>> => {
    const sessions = input.listActiveRuntimeSessions();
    if (sessions.length === 0) return new Set();
    return input.readProjection((projection) => {
      const ids = new Set<string>();
      for (const session of sessions) {
        const taskId = projection.readRuntimeDispatch(session.runtimeSessionId)?.payload.taskId;
        if (typeof taskId === "string" && taskId.length > 0) ids.add(taskId);
      }
      return ids;
    });
  };
  const consume = async (trigger: RemoteQueuedSteerTrigger): Promise<void> => {
    const active = await activeTaskIds();
    await consumeRemoteQueuedSteersOnEdge({
      nodeId: input.getNodeId(),
      now: input.now,
      inFlight,
      isTaskActiveLocally: (taskId) => active.has(taskId),
      syncReplica: input.syncReplica,
      readProjection: input.readProjection,
      readBlob: input.readBlob,
      publisher: { publishInboxEvent: input.publishInboxEvent },
      spawnLocalContinuation: input.spawnLocalContinuation,
      trigger,
    });
  };
  const drainStopped = async (): Promise<void> => {
    const active = await activeTaskIds();
    const triggers = await input.readProjection((projection) =>
      discoverStoppedEdgeQueuedSteerTriggers(projection, input.getNodeId(), (taskId) => active.has(taskId)),
    );
    for (const trigger of triggers) {
      await consume(trigger).catch((error: unknown) => console.error("[runtime-edge-queued-steer]", error));
    }
  };
  return { consume, drainStopped };
}
