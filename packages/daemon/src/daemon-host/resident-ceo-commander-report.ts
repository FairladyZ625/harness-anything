import { randomUUID } from "node:crypto";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import {
  classifyResidentCeoInboxItem,
  parseResidentCeoCommanderReportDecision,
  type ResidentCeoCommanderReportKind,
} from "@harness-anything/kernel/internal/domain/resident-ceo-report-routing.ts";
import type { ResidentCeoProfile } from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type { ResidentCeoProposalDraft } from "@harness-anything/application/internal/commands/resident-ceo.ts";
import type { DaemonHost } from "./daemon-host-types.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

export interface ActiveCommanderReportWake {
  readonly item: InboxItem;
  readonly taskId: string;
  readonly reportKind: ResidentCeoCommanderReportKind;
}

export function buildResidentCeoCommanderReportPrompt(
  profile: ResidentCeoProfile,
  report: ActiveCommanderReportWake,
): string {
  return [
    `You received a Commander ${report.reportKind} report for existing task ${report.taskId}.`,
    "Do NOT propose creating a new task or delegation proposal for this existing task.",
    "Respond directly with clear engineering/coordination guidance; the daemon will automatically inject your answer back into the Commander via `ha runtime steer --mode queue`.",
    'ONLY if answering requires authority beyond Resident CEO (credentials, host services, external publication, Tier 2 merge/consent/force-takeover, or explicit owner approval), reply with JSON: {"action":"escalate_human","reason":"<why owner approval is required>"}.',
    ...(profile.defaultWorkId ? [`Configured default workId: ${profile.defaultWorkId}`] : []),
    JSON.stringify({
      source: "runtime_report",
      taskId: report.taskId,
      reportKind: report.reportKind,
      itemId: report.item.itemId,
      enqueuedAt: report.item.enqueuedAt,
      summary: report.item.summary,
    }),
  ].join("\n");
}

export async function settleResidentCeoCommanderReportTurn(input: {
  readonly report: ActiveCommanderReportWake;
  readonly principalPersonId: string;
  readonly wakeId: string;
  readonly response: string;
  readonly steerCommander: (taskId: string, prompt: string, idempotencyKey: string) => Promise<void>;
  readonly recordEscalationProposal?: (
    draft: ResidentCeoProposalDraft,
  ) => Promise<{ readonly proposal?: { readonly proposalId?: string } } | unknown>;
}): Promise<{
  readonly resolution: "steer_commander" | "escalate_human";
  readonly taskId: string;
  readonly proposalId: string | null;
  readonly detail: string;
}> {
  const decision = parseResidentCeoCommanderReportDecision(input.response, { taskId: input.report.taskId });
  if (decision.mode === "steer_commander") {
    const steeredPrompt = `[resident-ceo-reply:${input.report.reportKind}] ${decision.prompt}`;
    await input.steerCommander(decision.taskId, steeredPrompt, `resident-ceo-report-steer-${input.report.item.itemId}`);
    return {
      resolution: "steer_commander",
      taskId: decision.taskId,
      proposalId: null,
      detail: `Autonomous reply steered into task:${decision.taskId}.`,
    };
  }

  let proposalId: string | null = null;
  if (input.recordEscalationProposal) {
    const recorded = await input.recordEscalationProposal({
      peerRequestId: `commander-report:${input.report.item.itemId}`,
      fromPersonId: input.report.item.senderPersonId ?? input.principalPersonId,
      summary: input.report.item.summary,
      actionKind: "start_and_dispatch_existing",
      sourceChannel: "peer-request",
      targetTaskId: input.report.taskId,
      proposedTitle: `[Escalated ${input.report.reportKind}] ${input.report.taskId}`,
      proposedWorkId: input.report.item.workId ?? null,
      proposedAgentId: null,
      proposedTargetNodeId: null,
      proposedSupersedesTaskId: null,
      proposedPrompt: decision.reason,
      rationale: decision.reason,
      wakeId: input.wakeId,
    });
    if (recorded !== null && typeof recorded === "object" && "proposal" in recorded) {
      const proposal = (recorded as { readonly proposal?: { readonly proposalId?: unknown } }).proposal;
      if (typeof proposal?.proposalId === "string") proposalId = proposal.proposalId;
    }
  }
  return {
    resolution: "escalate_human",
    taskId: input.report.taskId,
    proposalId,
    detail: decision.reason,
  };
}

/** Pick the next actionable Commander `runtime_report` item from `person:<owner>` pending inbox items. */
export function selectNextCommanderReportItem(
  inboxItems: readonly InboxItem[] | undefined,
  handledItemIds: ReadonlySet<string>,
):
  | { readonly kind: "steer_triage"; readonly report: ActiveCommanderReportWake }
  | { readonly kind: "observe_only"; readonly item: InboxItem; readonly taskId: string }
  | null {
  if (!Array.isArray(inboxItems) || inboxItems.length === 0) return null;
  for (const item of inboxItems) {
    if (handledItemIds.has(item.itemId)) continue;
    const classified = classifyResidentCeoInboxItem(item);
    if (classified.route === "commander_report_steer") {
      return {
        kind: "steer_triage",
        report: {
          item,
          taskId: classified.taskId,
          reportKind: classified.reportKind,
        },
      };
    }
    if (classified.route === "commander_report_observe") {
      return { kind: "observe_only", item, taskId: classified.taskId };
    }
  }
  return null;
}

/** Durably claim and complete a processed `person:<owner>` inbox item via `runtimeIngress`. */
export async function completePersonInboxItem(input: {
  readonly host: Pick<DaemonHost, "runtimeIngress">;
  readonly repoId: string;
  readonly inboxId: string;
  readonly itemId: string;
  readonly dispatchId: string | null;
  readonly now: () => string;
  readonly auth: DaemonAuthenticationContext;
}): Promise<void> {
  const claimId = `resident-ceo-${randomUUID().slice(0, 12)}`;
  const at = input.now();
  const leaseUntil = new Date(Date.parse(at) + 300_000).toISOString();
  await input.host.runtimeIngress(
    input.repoId,
    {
      kind: "event",
      type: "inbox_item_claimed",
      opId: `resident-ceo-inbox-claim-${input.itemId}-${claimId}`,
      payload: {
        inboxId: input.inboxId,
        itemId: input.itemId,
        claimId,
        claimedAt: at,
        leaseUntil,
      },
    },
    input.auth,
  );
  await input.host.runtimeIngress(
    input.repoId,
    {
      kind: "event",
      type: "inbox_item_completed",
      opId: `resident-ceo-inbox-complete-${input.itemId}-${claimId}`,
      payload: {
        inboxId: input.inboxId,
        itemId: input.itemId,
        claimId,
        dispatchId: input.dispatchId,
        completedAt: input.now(),
      },
    },
    input.auth,
  );
}
