import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { writeFileDurably } from "@harness-anything/storage";
import {
  classifyResidentCeoLeaseOwnership,
  effectiveResidentCeoExecutionPolicy,
  evaluateResidentCeoLeaseBlock,
  parseResidentCeoTurnActions,
  RESIDENT_CEO_MAX_HA_COMMANDS_PER_TURN,
  RESIDENT_CEO_MAX_TIER0_ACTIONS_PER_TURN,
  type ResidentCeoHistoryExecutionSummary,
  type ResidentCeoWakeCause,
  type ResidentCeoLeaseSnapshot,
  type ResidentCeoProfile,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type {
  ResidentCeoActionReceipt,
  ResidentCeoDelegationExecutor,
  ResidentCeoHaCommandInput,
  ResidentCeoHaCommandReceipt,
  ResidentCeoProposalDraft,
  ResidentCeoTier0ActionInput,
} from "@harness-anything/application/internal/commands/resident-ceo.ts";
import type { DaemonHost } from "./daemon-host-types.ts";
import {
  isResidentCeoAcceptedWriteOutcome,
  residentCeoHaCommandProtocolLines,
  residentCeoReceiptFailureMessage,
} from "./resident-ceo-ha-broker.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

export interface ResidentCeoActionBridge {
  readonly host: Pick<DaemonHost, "run" | "spawnRuntime"> &
    Partial<
      Pick<
        DaemonHost,
        | "steerRuntime"
        | "read"
        | "cancelRuntime"
        | "residentCeo"
        | "runtimeInstance"
        | "handoffRuntime"
        | "decisionProvider"
        | "status"
        | "configureNodeAutoClaim"
      >
    >;
  readonly codedError: (code: string, message: string) => Error;
  readonly resolveLocalNodeId?: () => string | null;
  readonly resolveRepoRoot?: () => string | null;
  readonly now?: () => string;
}

function parseReceiptEvidence(evidence: unknown): Record<string, unknown> | null {
  if (typeof evidence !== "string" || evidence.trim().length === 0) return null;
  const parsed: unknown = JSON.parse(evidence);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function extractTaskSnapshot(evidence: Record<string, unknown> | null): {
  readonly task: {
    readonly taskId?: unknown;
    readonly status?: unknown;
    readonly iteration?: unknown;
    readonly packageDisposition?: unknown;
  } | null;
  readonly lease: ResidentCeoLeaseSnapshot | null;
  readonly executions: readonly unknown[];
  readonly packagePath: string | null;
  readonly revision: number | null;
} {
  const task =
    evidence?.task && typeof evidence.task === "object" && !Array.isArray(evidence.task)
      ? (evidence.task as {
          readonly taskId?: unknown;
          readonly status?: unknown;
          readonly iteration?: unknown;
          readonly packageDisposition?: unknown;
        })
      : null;
  const lease =
    evidence?.lease && typeof evidence.lease === "object" && !Array.isArray(evidence.lease)
      ? (evidence.lease as ResidentCeoLeaseSnapshot)
      : null;
  const executions = Array.isArray(evidence?.executions) ? evidence.executions : [];
  const packagePath =
    typeof evidence?.packagePath === "string" && evidence.packagePath.trim().length > 0
      ? evidence.packagePath.trim()
      : null;
  const revision =
    typeof evidence?.revision === "number" && Number.isSafeInteger(evidence.revision) && evidence.revision >= 0
      ? evidence.revision
      : null;
  return { task, lease, executions, packagePath, revision };
}

function requireUnblockedLease(
  bridge: ResidentCeoActionBridge,
  taskId: string,
  lease: ResidentCeoLeaseSnapshot | null,
  principalPersonId: string | null,
  nowIso: string,
): { readonly hasOwnExpiredLease: boolean } {
  const checked = evaluateResidentCeoLeaseBlock({ taskId, lease, principalPersonId, nowIso });
  if (checked.blocked) throw bridge.codedError(checked.code, checked.message);
  return { hasOwnExpiredLease: checked.hasOwnExpiredLease };
}

const TERMINAL_DISPATCH_STATES = new Set([
  "closed",
  "succeeded",
  "failed",
  "cancelled",
  "stopped",
  "lost",
  "completed",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function findInFlightDispatchId(rows: readonly unknown[]): string | null {
  for (const raw of rows) {
    const row = asRecord(raw);
    if (row === null) return "unknown";
    const id = typeof row.dispatchId === "string" && row.dispatchId.length > 0 ? row.dispatchId : "unknown";
    const lifecycle = asRecord(row.lifecycle);
    if (lifecycle !== null) {
      if (typeof lifecycle.status === "string" && lifecycle.status !== "ready") return id;
      if (typeof lifecycle.groupPhase === "string" && lifecycle.groupPhase !== "closed") return id;
      if (typeof lifecycle.state === "string" && lifecycle.state !== "closed") return id;
      const stagePhase = lifecycle.attemptPhase;
      if (typeof stagePhase === "string" && stagePhase !== "closed") return id;
      const lcRules = asRecord(lifecycle.policy);
      if (lcRules !== null) {
        const settled = lcRules.groupSettled;
        const alive = lcRules.processAlive;
        if (settled === false || alive === true) return id;
      }
    }
    if (typeof row.state === "string" && !TERMINAL_DISPATCH_STATES.has(row.state)) return id;
    if (row.status === "running" || row.status === "queued") return id;
    if (
      lifecycle === null &&
      row.state === undefined &&
      row.status === undefined &&
      row.endedAt === null &&
      row.outcome === null
    ) {
      return id;
    }
  }
  return null;
}

function findActiveExecutionId(task: { readonly iteration?: unknown }, executions: readonly unknown[]): string | null {
  const iteration = typeof task.iteration === "number" ? task.iteration : null;
  for (const raw of executions) {
    const candidate = asRecord(raw);
    if (candidate === null || candidate.state !== "active") continue;
    if (iteration !== null && candidate.iteration !== iteration) continue;
    if (typeof candidate.executionId === "string" && candidate.executionId.length > 0) {
      return candidate.executionId;
    }
  }
  return null;
}

function findRecoverableImplementationDispatchId(rows: readonly unknown[], executionId: string): string | null {
  let latest: Record<string, unknown> | null = null;
  let latestStartedAt = "";
  for (const raw of rows) {
    const row = asRecord(raw);
    if (row === null) continue;
    if (typeof row.dispatchId !== "string" || row.dispatchId.length === 0) continue;
    if (row.executionId !== executionId) continue;
    if (row.role === "reviewer" || row.role === "read-only") continue;
    const startedAt = typeof row.startedAt === "string" ? row.startedAt : "";
    if (latest === null || startedAt.localeCompare(latestStartedAt) >= 0) {
      latest = row;
      latestStartedAt = startedAt;
    }
  }
  if (latest === null) return null;
  const lifecycle = asRecord(latest.lifecycle);
  const lcRules = lifecycle !== null ? asRecord(lifecycle.policy) : null;
  const recoverable = lcRules?.canRecover;
  return recoverable === true && typeof latest.dispatchId === "string" ? latest.dispatchId : null;
}

export const RESIDENT_CEO_MAX_DELEGATION_TURNS = 3;
export const RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS = 12_000;

function boundText(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  return maxChars === 1 ? "…" : `${value.slice(0, maxChars - 1)}…`;
}

export function shouldContinueResidentCeoDelegationReadFollowup(input: {
  readonly cause: ResidentCeoWakeCause;
  readonly roundIndex: number;
  readonly maxTurns?: number;
  readonly actionReceipts: readonly ResidentCeoActionReceipt[];
}): boolean {
  const maxTurns = input.maxTurns ?? RESIDENT_CEO_MAX_DELEGATION_TURNS;
  return (
    input.cause === "delegation" &&
    input.roundIndex + 1 < maxTurns &&
    input.actionReceipts.length > 0 &&
    input.actionReceipts.every(
      (receipt) =>
        receipt.tier === "ha_command" &&
        receipt.riskTier === "read_only" &&
        (receipt.outcome === "executed" || receipt.outcome === "failed"),
    )
  );
}

export function buildResidentCeoReadFollowupPrompt(input: {
  readonly roundIndex: number;
  readonly maxTurns?: number;
  readonly actionReceipts: readonly ResidentCeoActionReceipt[];
  readonly maxChars?: number;
}): string {
  const maxTurns = input.maxTurns ?? RESIDENT_CEO_MAX_DELEGATION_TURNS;
  const maxChars = input.maxChars ?? RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS;
  const completedTurn = input.roundIndex + 1;
  const nextTurn = completedTurn + 1;
  const header = `Read-only HA command receipts from turn ${completedTurn}/${maxTurns}:`;
  const footer =
    nextTurn >= maxTurns
      ? `This is turn ${nextTurn}/${maxTurns} (final turn). Based on the receipts above, emit the concrete authorized action JSON (for example promote_and_dispatch, start_and_dispatch_existing, or an operational ha_command) or a final plain-text answer.`
      : `This is turn ${nextTurn}/${maxTurns}. Based on the receipts above, emit the concrete authorized action JSON (for example promote_and_dispatch or start_and_dispatch_existing), run another read-only ha_command lookup if needed, or reply in plain text.`;
  const overhead = header.length + footer.length + 4;
  const bodyCharCap = Math.max(0, maxChars - overhead);
  const lines: string[] = [];
  let used = 0;
  for (let index = 0; index < input.actionReceipts.length; index += 1) {
    const item = input.actionReceipts[index]!;
    const remainingItems = input.actionReceipts.length - index;
    const separatorCost = lines.length > 0 ? 1 : 0;
    const remainingChars = bodyCharCap - used - separatorCost;
    if (remainingChars <= 0) break;
    const share = Math.max(1, Math.floor(remainingChars / remainingItems));
    const refPart = item.targetRef ? ` (${item.targetRef})` : item.resultRef ? ` (${item.resultRef})` : "";
    const statusPrefix = item.outcome === "failed" ? `FAILED(${item.errorCode || "unknown"}): ` : "";
    const line = boundText(`- [${item.actionKind}${refPart}] ${statusPrefix}${item.detail}`, share);
    lines.push(line);
    used += separatorCost + line.length;
  }
  const combined = lines.length > 0 ? `${header}\n${lines.join("\n")}\n\n${footer}` : `${header}\n\n${footer}`;
  return boundText(combined, maxChars);
}

const RESIDENT_CEO_COLD_START_REQUEST_MARKER = "\n\nCurrent request:\n";

export function buildResidentCeoCrossInstanceReadFollowupPrompt(input: {
  readonly profile: ResidentCeoProfile;
  readonly originalPrompt: string;
  readonly roundIndex: number;
  readonly maxTurns?: number;
  readonly actionReceipts: readonly ResidentCeoActionReceipt[];
  readonly maxChars?: number;
}): string {
  const maxChars = input.maxChars ?? RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS;
  const trimmed = input.originalPrompt.trim();
  const currentIdx = trimmed.startsWith("Resident CEO deterministic state digest\n")
    ? trimmed.indexOf(RESIDENT_CEO_COLD_START_REQUEST_MARKER)
    : -1;
  const corePrompt =
    currentIdx >= 0 ? trimmed.slice(currentIdx + RESIDENT_CEO_COLD_START_REQUEST_MARKER.length).trim() : trimmed;
  const withConstraints = corePrompt.includes("You are the owner's Resident CEO running in a read-only sandbox")
    ? corePrompt
    : buildResidentCeoHumanChatPrompt(input.profile, corePrompt, true);
  const notice =
    "Session switched to a fallback runtime instance without prior provider session state; original delegation, action constraints, and bounded prior read receipts follow:";
  const separator = "\n\n";
  const baseCap = Math.max(0, Math.floor((maxChars - notice.length - separator.length * 2) * 0.6));
  const boundedBase = boundText(withConstraints, baseCap);
  const receiptCap = Math.max(0, maxChars - notice.length - boundedBase.length - separator.length * 2);
  const receiptsBlock = buildResidentCeoReadFollowupPrompt({
    roundIndex: input.roundIndex,
    ...(input.maxTurns === undefined ? {} : { maxTurns: input.maxTurns }),
    actionReceipts: input.actionReceipts,
    maxChars: receiptCap,
  });
  return boundText(`${notice}${separator}${boundedBase}${separator}${receiptsBlock}`, maxChars);
}

export function mergeResidentCeoExecutionSummaries(
  summaries: readonly ResidentCeoHistoryExecutionSummary[],
): ResidentCeoHistoryExecutionSummary {
  let inputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let outputTokens: number | undefined;
  let totalTokens: number | undefined;
  let toolCallCount: number | undefined;
  let model: string | undefined;
  let runtimeInstanceId: string | undefined;
  let permissionMode: string | null | undefined;
  for (const entry of summaries) {
    if (entry.model !== undefined) model = entry.model;
    if (entry.runtimeInstanceId !== undefined) runtimeInstanceId = entry.runtimeInstanceId;
    if (entry.permissionMode !== undefined) permissionMode = entry.permissionMode;
    if (typeof entry.inputTokens === "number") inputTokens = (inputTokens ?? 0) + entry.inputTokens;
    if (typeof entry.cachedInputTokens === "number")
      cachedInputTokens = (cachedInputTokens ?? 0) + entry.cachedInputTokens;
    if (typeof entry.outputTokens === "number") outputTokens = (outputTokens ?? 0) + entry.outputTokens;
    if (typeof entry.totalTokens === "number") totalTokens = (totalTokens ?? 0) + entry.totalTokens;
    if (typeof entry.toolCallCount === "number") toolCallCount = (toolCallCount ?? 0) + entry.toolCallCount;
  }
  const cacheDenominator = (inputTokens ?? 0) + (cachedInputTokens ?? 0);
  const hasCacheMetrics = inputTokens !== undefined || cachedInputTokens !== undefined;
  return {
    ...(runtimeInstanceId === undefined ? {} : { runtimeInstanceId }),
    ...(model === undefined ? {} : { model }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(hasCacheMetrics
      ? { cacheHitRate: cacheDenominator > 0 ? (cachedInputTokens ?? 0) / cacheDenominator : 0 }
      : {}),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(toolCallCount === undefined ? {} : { toolCallCount }),
    sessionTurnCount: summaries.length,
  };
}

export function buildResidentCeoHumanChatPrompt(
  profile: ResidentCeoProfile,
  message: string,
  external = false,
): string {
  if (effectiveResidentCeoExecutionPolicy(profile) !== "approval-gated") return message;
  return [
    "You are the owner's Resident CEO running in a read-only sandbox (permissionMode: read-only, MCP disabled).",
    "For normal questions, reply in plain text.",
    'When the sender asks you to execute an authorized Tier 0 or Tier 1 action, respond with a JSON object (optionally fenced in ```json) using either a single action or {"reply":"...","actions":[...]}.',
    "Supported Tier 0 actions (max 3 per turn): peer_ask {action,toPersonId,summary,requestKind?,claim?,requestedAction?,workId?}, peer_reply {action,requestId,claim,requestedAction?,outcome?,reason?}, runtime_steer {action,runtimeSessionId|dispatchId,prompt}.",
    external
      ? 'Supported Tier 1 actions (auto-executed for trusted senders under delegation trust/gate policy; otherwise queued for owner approval): promote_and_dispatch {action,title,workId?,agentId?,targetNodeId?,prompt?,rationale}, start_and_dispatch_existing {action,taskId,agentId?,targetNodeId?,prompt?,rationale}, archive_or_cancel_unleased {action,taskId,cleanupMode?:"archive"|"cancel",rationale}, doc_sync_plan {action,taskId,planContent,rationale}.'
      : 'Supported Tier 1 actions (owner-direct auto-executed on human-chat): promote_and_dispatch {action,title,workId?,agentId?,targetNodeId?,prompt?,rationale}, start_and_dispatch_existing {action,taskId,agentId?,targetNodeId?,prompt?,rationale}, archive_or_cancel_unleased {action,taskId,cleanupMode?:"archive"|"cancel",rationale}, doc_sync_plan {action,taskId,planContent,rationale}.',
    "Tier 2 actions (review_consent, task_complete, force_takeover, merge_pr, modify_ci_gate) are strictly forbidden and always fail-closed rejected.",
    ...residentCeoHaCommandProtocolLines(),
    ...(external
      ? [
          `Delegation Read-Then-Act: if your turn emits only read-only ha_command actions and all succeed, HA feeds the bounded receipts back in this same session (up to ${RESIDENT_CEO_MAX_DELEGATION_TURNS} turns total) so you can inspect the results and follow up with promote_and_dispatch or other authorized actions. If you already know the target action, emit it directly in this turn.`,
        ]
      : []),
    ...(profile.defaultWorkId ? [`Configured default workId: ${profile.defaultWorkId}`] : []),
    ...(profile.defaultAgentId ? [`Configured default agentId: ${profile.defaultAgentId}`] : []),
    external ? "External delegation (sender trust policy applies):" : "Owner message:",
    message,
  ].join("\n");
}

export function makeResidentCeoExtendedActionMethods(
  bridge: ResidentCeoActionBridge,
  repoId: string,
  auth: DaemonAuthenticationContext,
  assignToNode: NonNullable<ResidentCeoDelegationExecutor["assignToNode"]>,
): Pick<
  ResidentCeoDelegationExecutor,
  | "peerAsk"
  | "peerReply"
  | "runtimeSteer"
  | "createTask"
  | "startExistingTask"
  | "archiveOrCancelUnleased"
  | "syncTaskPlan"
> {
  const nowIso = (): string => bridge.now?.() ?? new Date().toISOString();

  return {
    peerAsk: async (input) => {
      const receipt = await bridge.host.run(
        repoId,
        {
          kind: "peer-ask",
          toPersonId: input.toPersonId,
          requestKind: input.requestKind ?? "question",
          summary: input.summary,
          claim: input.claim ?? input.summary,
          requestedAction: input.requestedAction ?? input.summary,
          ...(input.workId ? { workId: input.workId } : {}),
          ...(input.anchorRef ? { anchorRef: input.anchorRef } : {}),
          idempotencyKey: input.idempotencyKey,
        },
        auth,
      );
      if (!isResidentCeoAcceptedWriteOutcome(receipt.outcome)) {
        throw bridge.codedError(
          receipt.code ?? "resident_ceo_peer_ask_failed",
          residentCeoReceiptFailureMessage(receipt, "PeerRequest creation was rejected."),
        );
      }
      const parsed = parseReceiptEvidence(receipt.evidence);
      const reqObj =
        parsed?.request && typeof parsed.request === "object" && !Array.isArray(parsed.request)
          ? (parsed.request as { readonly requestId?: unknown })
          : null;
      const requestId =
        typeof reqObj?.requestId === "string"
          ? reqObj.requestId
          : typeof parsed?.requestId === "string"
            ? parsed.requestId
            : null;
      if (requestId === null) {
        throw bridge.codedError("resident_ceo_peer_ask_failed", "PeerRequest creation did not return a requestId.");
      }
      return { requestId };
    },
    peerReply: async (input) => {
      const outcome = input.outcome ?? "answered";
      const receipt = await bridge.host.run(
        repoId,
        {
          kind: "peer-reply",
          requestId: input.requestId,
          ...(outcome === "answered"
            ? {
                claim: input.claim ?? "Acknowledged.",
                requestedAction: input.requestedAction ?? "Review this update and follow up if needed.",
                ...(input.verification ? { verification: input.verification } : {}),
              }
            : outcome === "rejected"
              ? { outcome: "rejected", reason: input.reason ?? "Rejected by Resident CEO." }
              : { outcome: "done" }),
          idempotencyKey: input.idempotencyKey,
        },
        auth,
      );
      if (isResidentCeoAcceptedWriteOutcome(receipt.outcome)) {
        return { requestId: input.requestId, outcome };
      }
      throw bridge.codedError(
        receipt.code ?? "resident_ceo_peer_reply_failed",
        residentCeoReceiptFailureMessage(receipt, `Peer reply to ${input.requestId} was rejected.`),
      );
    },
    runtimeSteer: async (input) => {
      if (!bridge.host.steerRuntime) {
        throw bridge.codedError("resident_ceo_runtime_steer_unavailable", "DaemonHost steerRuntime is unavailable.");
      }
      const receipt = await bridge.host.steerRuntime(
        repoId,
        {
          ...(input.runtimeSessionId ? { runtimeSessionId: input.runtimeSessionId } : {}),
          ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
          prompt: input.prompt,
          idempotencyKey: input.idempotencyKey,
        },
        auth,
      );
      return {
        runtimeSessionId:
          typeof receipt.runtimeSessionId === "string" ? receipt.runtimeSessionId : (input.runtimeSessionId ?? ""),
        dispatchId: typeof receipt.dispatchId === "string" ? receipt.dispatchId : (input.dispatchId ?? ""),
        opId: typeof receipt.opId === "string" ? receipt.opId : input.idempotencyKey,
      };
    },
    createTask: async (input) => {
      const receipt = await bridge.host.run(
        repoId,
        {
          kind: "task-create",
          title: input.title,
          parentTaskId: input.workId,
          plan: input.plan,
          idempotencyKey: input.idempotencyKey,
        },
        auth,
      );
      if (!isResidentCeoAcceptedWriteOutcome(receipt.outcome)) {
        throw bridge.codedError(
          receipt.code ?? "resident_ceo_task_create_failed",
          residentCeoReceiptFailureMessage(receipt, "Task creation was rejected."),
        );
      }
      const directTaskId =
        "taskId" in receipt && typeof (receipt as { readonly taskId?: unknown }).taskId === "string"
          ? (receipt as { readonly taskId: string }).taskId
          : null;
      const parsed = directTaskId === null ? parseReceiptEvidence(receipt.evidence) : null;
      const taskObj =
        parsed?.task && typeof parsed.task === "object" && !Array.isArray(parsed.task)
          ? (parsed.task as { readonly taskId?: unknown })
          : null;
      const taskId =
        directTaskId ??
        (typeof taskObj?.taskId === "string"
          ? taskObj.taskId
          : typeof parsed?.taskId === "string"
            ? parsed.taskId
            : null);
      if (taskId === null) {
        throw bridge.codedError("resident_ceo_task_create_failed", "Task creation did not return a taskId.");
      }
      return { taskId };
    },
    startExistingTask: async (input) => {
      const shown = await bridge.host.run(repoId, { kind: "task-show", taskId: input.taskId }, auth);
      if (shown.outcome !== "applied" && shown.outcome !== "no_changes") {
        throw bridge.codedError(
          shown.code ?? "resident_ceo_task_show_failed",
          residentCeoReceiptFailureMessage(shown, `Failed to inspect existing task ${input.taskId}.`),
        );
      }
      const { task, lease, executions, revision } = extractTaskSnapshot(parseReceiptEvidence(shown.evidence));
      if (!task) {
        throw bridge.codedError("task_not_found", `Task ${input.taskId} was not found.`);
      }
      if (task.status !== "planned" && task.status !== "active") {
        throw bridge.codedError(
          "resident_ceo_task_not_planned",
          `start_and_dispatch_existing requires task ${input.taskId} to be planned or active, but its status is ${String(task.status)}.`,
        );
      }
      const localNodeId = bridge.resolveLocalNodeId?.() ?? null;
      const targetNodeId = input.targetNodeId ?? null;
      const isRemoteTargetNode = targetNodeId !== null && targetNodeId !== localNodeId;
      let needTaskStart = true;
      let recoverySource: { readonly dispatchId: string; readonly executionId: string } | null = null;
      let recoveryExpectedVersion: number | null =
        revision ??
        (typeof shown.revision === "number" && Number.isSafeInteger(shown.revision) && shown.revision >= 0
          ? shown.revision
          : null);

      if (task.status === "planned") {
        requireUnblockedLease(bridge, input.taskId, lease, null, nowIso());
        if (isRemoteTargetNode) {
          await assignToNode({
            taskId: input.taskId,
            targetNodeId,
            idempotencyKey: `resident-ceo-assign-existing-${input.idempotencyKey}`,
          });
          return {
            taskId: input.taskId,
            dispatchedTargetNodeId: targetNodeId,
            dispatchRuntimeSessionId: null,
            dispatchError: null,
          };
        }
      } else {
        if (isRemoteTargetNode) {
          throw bridge.codedError(
            "resident_ceo_task_not_planned",
            `start_and_dispatch_existing cannot assign active task ${input.taskId} to remote node ${targetNodeId}; cross-node assignment requires a planned task.`,
          );
        }
        const ownership = classifyResidentCeoLeaseOwnership({
          lease,
          principalPersonId: input.principalPersonId,
          nowIso: nowIso(),
        });
        if (ownership !== "none" && ownership !== "own_active" && ownership !== "own_expired") {
          throw bridge.codedError(
            "resident_ceo_foreign_lease_blocked",
            `Task ${input.taskId} holds a ${ownership} lease not owned by ${input.principalPersonId}; Resident CEO refuses to hijack it.`,
          );
        }
        if (!bridge.host.read) {
          throw bridge.codedError(
            "resident_ceo_task_dispatches_unavailable",
            `Cannot verify dispatches for active task ${input.taskId}: host.read is unavailable.`,
          );
        }
        const dispatchRead = await bridge.host.read(repoId, "repo.task.dispatches", { taskId: input.taskId }, auth);
        if (
          dispatchRead?.status !== "ready" ||
          !("dispatches" in dispatchRead) ||
          !Array.isArray(dispatchRead.dispatches)
        ) {
          throw bridge.codedError(
            "resident_ceo_task_dispatches_unavailable",
            `Cannot verify dispatches for active task ${input.taskId}: repo.task.dispatches status is ${String(dispatchRead?.status)}.`,
          );
        }
        const activeDispatchId = findInFlightDispatchId(dispatchRead.dispatches);
        if (activeDispatchId !== null) {
          throw bridge.codedError(
            "resident_ceo_task_dispatch_active",
            `Active task ${input.taskId} already has an in-flight dispatch (${activeDispatchId}).`,
          );
        }
        const activeExecutionId = findActiveExecutionId(task, executions);
        if (activeExecutionId !== null) {
          const recoverableDispatchId = findRecoverableImplementationDispatchId(
            dispatchRead.dispatches,
            activeExecutionId,
          );
          if (recoverableDispatchId !== null) {
            recoverySource = { dispatchId: recoverableDispatchId, executionId: activeExecutionId };
          }
        }
        needTaskStart = ownership !== "own_active";
      }

      if (needTaskStart) {
        const started = await bridge.host.run(repoId, { kind: "task-start", taskId: input.taskId }, auth);
        if (!isResidentCeoAcceptedWriteOutcome(started.outcome)) {
          throw bridge.codedError(
            started.code ?? "resident_ceo_task_start_failed",
            residentCeoReceiptFailureMessage(
              started,
              `Failed to start existing ${String(task.status)} task ${input.taskId}.`,
            ),
          );
        }
        recoveryExpectedVersion =
          started.outcome === "applied" &&
          typeof started.revision === "number" &&
          Number.isSafeInteger(started.revision) &&
          started.revision >= 0
            ? started.revision
            : null;
      }
      let dispatchRuntimeSessionId: string | null = null;
      let dispatchError: string | null = null;
      if (input.agentId) {
        const recoveryFence = recoverySource
          ? {
              dispatchId: recoverySource.dispatchId,
              executionId: recoverySource.executionId,
              ...(recoveryExpectedVersion === null ? {} : { expectedVersion: recoveryExpectedVersion }),
            }
          : null;
        const [spawned] = await Promise.allSettled([
          bridge.host.spawnRuntime(
            repoId,
            {
              agentId: input.agentId,
              taskId: input.taskId,
              ...(input.runtimeInstanceId ? { runtimeInstanceId: input.runtimeInstanceId } : {}),
              ...(input.model ? { model: input.model } : {}),
              prompt: input.prompt?.trim() || `Execute ${String(task.status)} task ${input.taskId}.`,
              dispatchKey: input.dispatchKey || input.idempotencyKey,
              ...(recoveryFence ? { recovery: recoveryFence } : {}),
            },
            auth,
          ),
        ]);
        if (spawned.status === "fulfilled" && typeof spawned.value.runtimeSessionId === "string") {
          dispatchRuntimeSessionId = spawned.value.runtimeSessionId;
        } else if (spawned.status === "rejected") {
          dispatchError = spawned.reason instanceof Error ? spawned.reason.message : String(spawned.reason);
        } else {
          dispatchError = "Controlled agent dispatch did not return a runtime session id.";
        }
      }
      return {
        taskId: input.taskId,
        dispatchedTargetNodeId: null,
        dispatchRuntimeSessionId,
        dispatchError,
      };
    },
    archiveOrCancelUnleased: async (input) => {
      const shown = await bridge.host.run(repoId, { kind: "task-show", taskId: input.taskId }, auth);
      if (shown.outcome !== "applied" && shown.outcome !== "no_changes") {
        throw bridge.codedError(
          shown.code ?? "resident_ceo_task_show_failed",
          residentCeoReceiptFailureMessage(shown, `Failed to inspect task ${input.taskId} before cleanup.`),
        );
      }
      const { task, lease, executions } = extractTaskSnapshot(parseReceiptEvidence(shown.evidence));
      if (!task) {
        throw bridge.codedError("task_not_found", `Task ${input.taskId} was not found.`);
      }
      const { hasOwnExpiredLease } = requireUnblockedLease(
        bridge,
        input.taskId,
        lease,
        input.principalPersonId,
        nowIso(),
      );
      const isTerminal = task.status === "done" || task.status === "cancelled";
      const wantArchive = input.cleanupMode === "archive" || (input.cleanupMode == null && isTerminal);
      if (wantArchive) {
        if (task.packageDisposition === "archived") {
          return { taskId: input.taskId, appliedAction: "archived" };
        }
        const archived = await bridge.host.run(
          repoId,
          {
            kind: "task-archive",
            taskId: input.taskId,
            reason: input.reason,
            idempotencyKey: input.idempotencyKey,
          },
          auth,
        );
        if (!isResidentCeoAcceptedWriteOutcome(archived.outcome)) {
          throw bridge.codedError(
            archived.code ?? "resident_ceo_archive_failed",
            residentCeoReceiptFailureMessage(archived, `Failed to archive task ${input.taskId}.`),
          );
        }
        return { taskId: input.taskId, appliedAction: "archived" };
      }
      if (task.status === "cancelled") {
        return { taskId: input.taskId, appliedAction: "cancelled" };
      }
      if (task.status === "done") {
        throw bridge.codedError(
          "resident_ceo_invalid_cleanup",
          `Task ${input.taskId} is already done; use cleanupMode="archive" instead of cancel.`,
        );
      }
      if (hasOwnExpiredLease) {
        const released = await bridge.host.run(
          repoId,
          {
            kind: "task-release",
            taskId: input.taskId,
            reason: `Release expired own lease before Resident CEO cleanup: ${input.reason}`,
          },
          auth,
        );
        if (!isResidentCeoAcceptedWriteOutcome(released.outcome)) {
          throw bridge.codedError(
            released.code ?? "resident_ceo_release_failed",
            residentCeoReceiptFailureMessage(released, `Failed to release expired own lease on ${input.taskId}.`),
          );
        }
      }
      const cancelled = await bridge.host.run(
        repoId,
        {
          kind: "task-transition",
          taskId: input.taskId,
          status: "cancelled",
          reason: input.reason,
          ...(executions.length > 0 ? { force: true } : {}),
        },
        auth,
      );
      if (!isResidentCeoAcceptedWriteOutcome(cancelled.outcome)) {
        throw bridge.codedError(
          cancelled.code ?? "resident_ceo_cancel_failed",
          residentCeoReceiptFailureMessage(cancelled, `Failed to cancel unleased task ${input.taskId}.`),
        );
      }
      return { taskId: input.taskId, appliedAction: "cancelled" };
    },
    syncTaskPlan: async (input) => {
      const shown = await bridge.host.run(repoId, { kind: "task-show", taskId: input.taskId }, auth);
      if (shown.outcome !== "applied" && shown.outcome !== "no_changes") {
        throw bridge.codedError(
          shown.code ?? "resident_ceo_task_show_failed",
          residentCeoReceiptFailureMessage(shown, `Failed to inspect task ${input.taskId} before plan sync.`),
        );
      }
      const { task, lease, packagePath } = extractTaskSnapshot(parseReceiptEvidence(shown.evidence));
      if (!task) {
        throw bridge.codedError("task_not_found", `Task ${input.taskId} was not found.`);
      }
      if (task.status !== "planned") {
        throw bridge.codedError(
          "resident_ceo_task_not_planned",
          `doc_sync_plan requires task ${input.taskId} to be planned, but its status is ${String(task.status)}.`,
        );
      }
      requireUnblockedLease(bridge, input.taskId, lease, null, nowIso());
      if (packagePath === null) {
        throw bridge.codedError("resident_ceo_doc_sync_failed", `Task ${input.taskId} has no packagePath.`);
      }
      const rootDir = bridge.resolveRepoRoot?.() ?? null;
      if (rootDir === null) {
        throw bridge.codedError(
          "resident_ceo_doc_sync_failed",
          "Repository root directory is unavailable for doc_sync_plan.",
        );
      }
      const authoredRoot = resolveHarnessLayout(rootDir).authoredRoot;
      const planLogicalPath = `${packagePath}/task_plan.md`;
      const planAbsPath = path.resolve(authoredRoot, ...planLogicalPath.split("/"));
      const rel = path.relative(authoredRoot, planAbsPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw bridge.codedError("invalid_field", `Unsafe task_plan.md target path: ${planLogicalPath}.`);
      }
      if (existsSync(planAbsPath) && lstatSync(planAbsPath).isSymbolicLink()) {
        throw bridge.codedError("invalid_field", `Refusing to write symbolic link ${planLogicalPath}.`);
      }
      const normalizedBody = input.planContent.endsWith("\n") ? input.planContent : `${input.planContent}\n`;
      writeFileDurably(planAbsPath, normalizedBody);
      const submitted = await bridge.host.run(repoId, { kind: "doc-submit", paths: [planLogicalPath] }, auth);
      if (!isResidentCeoAcceptedWriteOutcome(submitted.outcome)) {
        throw bridge.codedError(
          submitted.code ?? "resident_ceo_doc_sync_failed",
          residentCeoReceiptFailureMessage(submitted, `doc-submit failed for ${planLogicalPath}.`),
        );
      }
      return { taskId: input.taskId, path: planLogicalPath };
    },
  };
}

interface ResidentCeoTurnActionServicePort {
  readonly executeTier0Action: (input: ResidentCeoTier0ActionInput) => Promise<ResidentCeoActionReceipt>;
  readonly executeHaCommand?: (input: ResidentCeoHaCommandInput) => Promise<ResidentCeoHaCommandReceipt>;
  readonly recordProposal: (draft: ResidentCeoProposalDraft) => Promise<{
    readonly proposal: {
      readonly proposalId: string;
      readonly actionKind?: string;
      readonly status: string;
      readonly approvalMode: ResidentCeoActionReceipt["approvalMode"];
      readonly promotedTaskId: string | null;
      readonly targetTaskId?: string | null;
      readonly dispatchRuntimeSessionId: string | null;
      readonly dispatchError: string | null;
    };
    readonly autoApproved: boolean;
    readonly errorCode?: string | null;
  }>;
  readonly recordTier2Rejection: (input: {
    readonly wakeId: string;
    readonly channel: ResidentCeoWakeCause;
    readonly actorPersonId: string;
    readonly rawAction: string;
    readonly rationale: string;
  }) => Promise<ResidentCeoActionReceipt>;
  readonly recordDeniedAction: (input: {
    readonly wakeId: string;
    readonly channel: ResidentCeoWakeCause;
    readonly tier: "tier0" | "tier1" | "tier2" | "ha_command";
    readonly actionKind: string;
    readonly actorPersonId: string;
    readonly errorCode: string;
    readonly detail: string;
    readonly targetRef?: string | null;
  }) => Promise<ResidentCeoActionReceipt>;
}

function extractOwnerMessage(prompt: string): string {
  const marker = "\nOwner message:\n";
  const index = prompt.lastIndexOf(marker);
  return index >= 0 ? prompt.slice(index + marker.length).trim() : prompt.trim();
}

export async function settleResidentCeoHumanChatTurn(rawInput: {
  readonly profile: ResidentCeoProfile;
  readonly principalPersonId: string;
  readonly callerId?: string;
  readonly wakeId: string;
  readonly roundIndex?: number;
  readonly userMessage: string;
  readonly response: string;
  readonly service: ResidentCeoTurnActionServicePort;
}): Promise<{ readonly response: string; readonly actionReceipts: readonly ResidentCeoActionReceipt[] }> {
  const roundIndex = rawInput.roundIndex ?? 0;
  const input =
    roundIndex === 0 || !rawInput.service.executeHaCommand
      ? rawInput
      : {
          ...rawInput,
          service: {
            ...rawInput.service,
            executeHaCommand: (haInput: ResidentCeoHaCommandInput) =>
              rawInput.service.executeHaCommand!({
                ...haInput,
                sequence: roundIndex * 1_000 + haInput.sequence,
              }),
          },
        };
  if (effectiveResidentCeoExecutionPolicy(input.profile) !== "approval-gated") {
    return { response: input.response, actionReceipts: [] };
  }
  const channel = input.callerId === undefined ? "human-chat" : "delegation";
  const actorPersonId = input.callerId ?? input.principalPersonId;
  const cleanUserMessage =
    input.userMessage.split("External delegation (sender trust policy applies):\n").at(-1) ?? input.userMessage;
  const summary = channel === "human-chat" ? extractOwnerMessage(input.userMessage) : cleanUserMessage;
  const parsed = parseResidentCeoTurnActions(input.response, {
    channel,
    fallbackToProposeTask: false,
    fallback: {
      summary,
      defaultWorkId: input.profile.defaultWorkId ?? null,
      defaultAgentId: input.profile.defaultAgentId ?? null,
      requestedAction: summary,
    },
  });
  if (parsed.mode === "reply_only" || parsed.mode === "advise_only") {
    return { response: parsed.replyText, actionReceipts: [] };
  }
  const receipts: ResidentCeoActionReceipt[] = [];
  let tier0Count = 0;
  let haCount = 0;
  for (let index = 0; index < parsed.actions.length; index += 1) {
    const action = parsed.actions[index]!;
    if (action.tier === "ha_command") {
      const limited = haCount >= RESIDENT_CEO_MAX_HA_COMMANDS_PER_TURN;
      haCount += 1;
      if (limited || !input.service.executeHaCommand) {
        receipts.push(
          await input.service.recordDeniedAction({
            wakeId: input.wakeId,
            channel,
            tier: "ha_command",
            actionKind: action.command,
            actorPersonId,
            errorCode: limited ? "resident_ceo_ha_command_limit_exceeded" : "resident_ceo_delegation_unavailable",
            detail: limited
              ? `HA command ${action.command} exceeded per-turn limit (${RESIDENT_CEO_MAX_HA_COMMANDS_PER_TURN}).`
              : "HA command broker is not available.",
          }),
        );
        continue;
      }
      receipts.push(
        await input.service.executeHaCommand({
          wakeId: input.wakeId,
          channel,
          actorPersonId,
          sequence: index,
          command: action.command,
          args: action.args,
          rationale: action.rationale,
          summary,
        }),
      );
      continue;
    }
    if (action.tier === "tier2") {
      receipts.push(
        await input.service.recordTier2Rejection({
          wakeId: input.wakeId,
          channel,
          actorPersonId,
          rawAction: action.rawAction,
          rationale: action.rationale,
        }),
      );
      continue;
    }
    if (action.tier === "rejected") {
      receipts.push(
        await input.service.recordDeniedAction({
          wakeId: input.wakeId,
          channel,
          tier: "tier1",
          actionKind: action.rawAction || "unknown",
          actorPersonId,
          errorCode: action.errorCode,
          detail: action.reason,
        }),
      );
      continue;
    }
    if (action.tier === "tier0") {
      if (tier0Count >= RESIDENT_CEO_MAX_TIER0_ACTIONS_PER_TURN) {
        receipts.push(
          await input.service.recordDeniedAction({
            wakeId: input.wakeId,
            channel,
            tier: "tier0",
            actionKind: action.actionKind,
            actorPersonId,
            errorCode: "resident_ceo_tier0_limit_exceeded",
            detail: `Tier 0 action ${action.actionKind} exceeded per-turn limit (${RESIDENT_CEO_MAX_TIER0_ACTIONS_PER_TURN}).`,
          }),
        );
        continue;
      }
      tier0Count += 1;
      receipts.push(
        await input.service.executeTier0Action({
          wakeId: input.wakeId,
          channel,
          actorPersonId,
          targetPersonId: action.actionKind === "peer_ask" ? action.toPersonId : null,
          action,
        }),
      );
      continue;
    }
    const syntheticPeerId =
      roundIndex === 0 ? `${channel}:${input.wakeId}:${index}` : `${channel}:${input.wakeId}:r${roundIndex}:${index}`;
    const recorded = await input.service.recordProposal({
      peerRequestId: syntheticPeerId,
      fromPersonId: actorPersonId,
      summary,
      actionKind: action.actionKind,
      sourceChannel: channel,
      targetTaskId: action.actionKind === "promote_and_dispatch" ? null : action.targetTaskId,
      cleanupMode: action.actionKind === "archive_or_cancel_unleased" ? action.cleanupMode : null,
      planContent: action.actionKind === "doc_sync_plan" ? action.planContent : null,
      proposedTitle: action.proposedTitle,
      proposedWorkId:
        action.actionKind === "promote_and_dispatch" ? action.proposedWorkId : (input.profile.defaultWorkId ?? null),
      proposedAgentId:
        action.actionKind === "promote_and_dispatch" || action.actionKind === "start_and_dispatch_existing"
          ? action.proposedAgentId
          : null,
      proposedTargetNodeId:
        action.actionKind === "promote_and_dispatch" || action.actionKind === "start_and_dispatch_existing"
          ? action.proposedTargetNodeId
          : null,
      proposedSupersedesTaskId: action.actionKind === "promote_and_dispatch" ? action.proposedSupersedesTaskId : null,
      proposedPrompt:
        action.actionKind === "promote_and_dispatch" || action.actionKind === "start_and_dispatch_existing"
          ? action.proposedPrompt
          : null,
      rationale: action.rationale,
      wakeId: input.wakeId,
    });
    const outcome =
      recorded.proposal.status === "promoted"
        ? "executed"
        : recorded.proposal.status === "failed"
          ? "denied"
          : "proposed";
    receipts.push({
      tier: "tier1",
      actionKind: action.actionKind,
      outcome,
      approvalMode: recorded.proposal.approvalMode,
      targetRef: recorded.proposal.targetTaskId ?? recorded.proposal.promotedTaskId ?? null,
      resultRef: recorded.proposal.promotedTaskId,
      proposalId: recorded.proposal.proposalId,
      taskId: recorded.proposal.promotedTaskId,
      runtimeSessionId: recorded.proposal.dispatchRuntimeSessionId,
      errorCode: recorded.errorCode ?? null,
      detail:
        recorded.proposal.dispatchError ??
        `${action.actionKind} (${recorded.proposal.status}${recorded.proposal.promotedTaskId ? ` -> ${recorded.proposal.promotedTaskId}` : ""})`,
    });
  }
  const summaryLines = receipts.map((item) => {
    const refPart = item.requestId
      ? ` requestId=${item.requestId}`
      : item.taskId
        ? ` taskId=${item.taskId}`
        : item.resultRef
          ? ` ref=${item.resultRef}`
          : "";
    const errPart = item.errorCode ? ` error=${item.errorCode}` : "";
    return `[${item.tier}:${item.actionKind}] ${item.outcome}${refPart}${errPart} — ${item.detail}`;
  });
  const baseReply = parsed.replyText?.trim() ?? "";
  const combinedResponse = baseReply.length > 0 ? `${baseReply}\n${summaryLines.join("\n")}` : summaryLines.join("\n");
  return { response: combinedResponse || input.response, actionReceipts: receipts };
}
