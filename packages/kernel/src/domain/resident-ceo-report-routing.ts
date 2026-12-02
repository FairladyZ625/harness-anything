/**
 * L2 Resident CEO <-> L3 Commander inbox wake classifier & triage decision parser.
 *
 * Keeps `person:<owner>` `runtime_report(kind=question|blocker)` tied to an existing `taskId`
 * out of the new-task `ResidentCeoDelegationProposal` flow: Resident CEO answers autonomously
 * and injects guidance back into `task:<taskId>` via `runtime steer`, escalating to human
 * approval only when the request exceeds authority (Tier 2 forbidden actions, host admin,
 * credentials, external publication, or explicit `escalate_human`).
 */
import type { InboxItem } from "./inbox.ts";
import { parseResidentCeoTurnActions } from "./resident-ceo-actions.ts";

export type ResidentCeoCommanderReportKind = "question" | "blocker";

export type ResidentCeoInboxClassification =
  | {
      readonly route: "commander_report_steer";
      readonly itemId: string;
      readonly taskId: string;
      readonly reportKind: ResidentCeoCommanderReportKind;
    }
  | {
      readonly route: "commander_report_observe";
      readonly itemId: string;
      readonly taskId: string;
      readonly reportKind: "milestone" | "converged";
    }
  | { readonly route: "peer_delegation"; readonly itemId: string }
  | { readonly route: "ignore"; readonly itemId: string };

const REPORT_SOURCE_REF_TASK_PATTERN = /^task\/(task_[^/\s]+)\/(milestone|blocker|question|converged)$/u;

export function extractRuntimeReportTaskId(
  item: Pick<InboxItem, "correlationId" | "sourceRef" | "taskId">,
): string | null {
  if (typeof item.correlationId === "string" && item.correlationId.startsWith("task_")) {
    return item.correlationId;
  }
  const match = REPORT_SOURCE_REF_TASK_PATTERN.exec(item.sourceRef);
  if (match?.[1]) return match[1];
  if (typeof item.taskId === "string" && item.taskId.startsWith("task_")) return item.taskId;
  return null;
}

/** Classify a `person:<owner>` inbox item so Commander task reports never fall into new-task delegation proposals. */
export function classifyResidentCeoInboxItem(
  item: Pick<InboxItem, "itemId" | "source" | "sourceRef" | "lane" | "correlationId" | "taskId">,
): ResidentCeoInboxClassification {
  if (item.source === "peer_request") {
    return { route: "peer_delegation", itemId: item.itemId };
  }
  if (item.source === "runtime_report") {
    const taskId = extractRuntimeReportTaskId(item);
    if (taskId !== null) {
      if (item.lane === "question" || item.lane === "blocker") {
        return {
          route: "commander_report_steer",
          itemId: item.itemId,
          taskId,
          reportKind: item.lane,
        };
      }
      if (item.lane === "milestone" || item.lane === "converged") {
        return {
          route: "commander_report_observe",
          itemId: item.itemId,
          taskId,
          reportKind: item.lane,
        };
      }
    }
  }
  return { route: "ignore", itemId: item.itemId };
}

export type ResidentCeoCommanderReportDecision =
  | {
      readonly mode: "steer_commander";
      readonly taskId: string;
      readonly prompt: string;
    }
  | {
      readonly mode: "escalate_human";
      readonly taskId: string;
      readonly reason: string;
      readonly rawAction: string | null;
    };

function extractJsonObject(
  raw: string,
): { readonly ok: true; readonly record: Record<string, unknown> } | { readonly ok: false } {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, record: parsed as Record<string, unknown> };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Parse Resident CEO's triage turn response for a Commander `question|blocker` report.
 * Defaults to autonomous guidance steered back to `task:<taskId>`, escalating to human approval
 * only when the CEO explicitly requests `escalate_human` or attempts a forbidden/over-authority action.
 */
export function parseResidentCeoCommanderReportDecision(
  response: string,
  input: { readonly taskId: string },
): ResidentCeoCommanderReportDecision {
  const trimmed = response.trim();
  const extracted = extractJsonObject(trimmed);
  if (extracted.ok) {
    const rawJson = extracted.record;
    const actionName = typeof rawJson.action === "string" ? rawJson.action.trim().toLowerCase() : "";
    if (actionName === "escalate_human" || actionName === "escalate" || actionName === "require_human_approval") {
      const reason =
        (typeof rawJson.reason === "string" && rawJson.reason.trim()) ||
        (typeof rawJson.rationale === "string" && rawJson.rationale.trim()) ||
        "Commander report requires owner/human approval beyond Resident CEO authority.";
      return {
        mode: "escalate_human",
        taskId: input.taskId,
        reason,
        rawAction: actionName,
      };
    }
    if (actionName === "runtime_steer" || actionName === "steer_commander") {
      const prompt =
        (typeof rawJson.prompt === "string" && rawJson.prompt.trim()) ||
        (typeof rawJson.message === "string" && rawJson.message.trim()) ||
        (typeof rawJson.reply === "string" && rawJson.reply.trim()) ||
        "";
      if (prompt.length > 0) {
        return { mode: "steer_commander", taskId: input.taskId, prompt };
      }
    }
  }

  const parsed = parseResidentCeoTurnActions(trimmed, {
    channel: "peer-request",
    fallbackToProposeTask: false,
    fallback: {
      summary: trimmed,
      defaultWorkId: null,
      defaultAgentId: null,
      requestedAction: "",
    },
  });
  if (parsed.mode === "actions") {
    for (const action of parsed.actions) {
      if (action.tier === "tier2") {
        return {
          mode: "escalate_human",
          taskId: input.taskId,
          reason: `Over-authority Tier 2 action (${action.rawAction}) requested for task ${input.taskId}: ${action.rationale || "requires human approval."}`,
          rawAction: action.rawAction,
        };
      }
      if (action.tier === "tier0" && action.actionKind === "runtime_steer" && action.prompt.trim().length > 0) {
        return { mode: "steer_commander", taskId: input.taskId, prompt: action.prompt.trim() };
      }
      if (action.tier === "ha_command") {
        return {
          mode: "escalate_human",
          taskId: input.taskId,
          reason: `Privileged command (${action.command}) requested while answering task ${input.taskId}: ${action.rationale || "requires human approval."}`,
          rawAction: action.command,
        };
      }
    }
  }

  return {
    mode: "steer_commander",
    taskId: input.taskId,
    prompt: trimmed.length > 0 ? trimmed : "Acknowledged; proceed within current task boundaries.",
  };
}
