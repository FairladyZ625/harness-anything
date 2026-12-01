import { useState } from "react";
import type { ResidentCeoActionAuditEntryRead, ResidentCeoDelegationProposalRead } from "../../api-client.ts";
import { t } from "../../i18n/index.tsx";
import { formatListTime, formatTime } from "../../model/time.ts";
import { EntityRefLink, entityRefOf } from "../../components/EntityRefLink.tsx";
import { Button } from "../../components/primitives/Button.tsx";
import { Section } from "../../components/primitives/Section.tsx";
import { StatusTag, type StatusTone } from "../../components/primitives/StatusTag.tsx";
import { TextInput } from "../../components/primitives/TextInput.tsx";

function proposalTone(status: ResidentCeoDelegationProposalRead["status"]): StatusTone {
  switch (status) {
    case "pending_approval":
      return "wait";
    case "promoted":
      return "done";
    case "rejected":
      return "cancel";
    case "failed":
      return "bad";
  }
}

function auditOutcomeTone(outcome: string): StatusTone {
  if (outcome === "executed") return "done";
  if (outcome === "proposed") return "wait";
  return "bad";
}

function riskTierTone(tier: string | null | undefined): StatusTone {
  if (tier === "read_only") return "neutral";
  if (tier === "operational") return "active";
  if (tier === "high_impact_governance") return "wait";
  return "bad";
}

function formatArgsPreview(args: Readonly<Record<string, unknown>>): string {
  const encoded = JSON.stringify(args);
  return encoded.length <= 240 ? encoded : `${encoded.slice(0, 239)}…`;
}

function formatGateVerdict(proposal: ResidentCeoDelegationProposalRead): string | null {
  const verdict = proposal.gateVerdict;
  if (!verdict) return null;
  const confidence =
    verdict.confidence !== null
      ? ` ${Math.round(verdict.confidence * 100)}% / ${Math.round(verdict.minConfidence * 100)}%`
      : "";
  const fallback = verdict.fallbackReason ? ` (${verdict.fallbackReason})` : "";
  return `${verdict.mode}: ${verdict.selected ?? "error"}${confidence}${fallback}`;
}

export function ResidentCeoProposalsPanel({
  proposals,
  actionAudit = [],
  defaultWorkId,
  approvingId,
  rejectingId,
  onApprove,
  onReject,
  onNavigateEntity,
}: {
  readonly proposals: readonly ResidentCeoDelegationProposalRead[];
  readonly actionAudit?: readonly ResidentCeoActionAuditEntryRead[];
  readonly defaultWorkId: string | null;
  readonly approvingId: string | null;
  readonly rejectingId: string | null;
  readonly onApprove: (input: { readonly proposalId: string; readonly workId?: string }) => void;
  readonly onReject: (input: { readonly proposalId: string; readonly reason: string }) => void;
  readonly onNavigateEntity: (ref: string) => void;
}) {
  const [showSettled, setShowSettled] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const [rejectDrafts, setRejectDrafts] = useState<Readonly<Record<string, string>>>({});
  const [openRejectId, setOpenRejectId] = useState<string | null>(null);
  const [workOverrides, setWorkOverrides] = useState<Readonly<Record<string, string>>>({});

  const pending = proposals.filter((item) => item.status === "pending_approval");
  const settled = proposals.filter((item) => item.status !== "pending_approval");

  if (proposals.length === 0 && actionAudit.length === 0) return null;

  const renderCard = (proposal: ResidentCeoDelegationProposalRead) => {
    const isPending = proposal.status === "pending_approval";
    const isHaCommand = proposal.actionKind === "ha_command" && proposal.haCommand != null;
    const needsWorkId = (proposal.actionKind ?? "promote_and_dispatch") === "promote_and_dispatch";
    const resolvedWorkId = needsWorkId ? (proposal.proposedWorkId ?? defaultWorkId ?? "") : "";
    const workInputValue = needsWorkId ? (workOverrides[proposal.proposalId] ?? resolvedWorkId) : "";
    const targetNode = proposal.dispatchedTargetNodeId ?? proposal.proposedTargetNodeId ?? null;
    const gateLabel = formatGateVerdict(proposal);
    const isRejectingThis = openRejectId === proposal.proposalId;
    const rejectReason = rejectDrafts[proposal.proposalId] ?? "";
    const busy = approvingId === proposal.proposalId || rejectingId === proposal.proposalId;
    const haCommand = proposal.haCommand ?? null;

    return (
      <article
        key={proposal.proposalId}
        data-testid={`resident-ceo-proposal-${proposal.proposalId}`}
        data-proposal-status={proposal.status}
        className="rounded-md border border-border-strong bg-surface-raised p-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <StatusTag
            tone={proposalTone(proposal.status)}
            label={t(`residentCeo.proposals.status.${proposal.status}`)}
          />
          {isHaCommand && haCommand ? (
            <>
              <StatusTag
                tone={riskTierTone(haCommand.riskTier)}
                label={`${t("residentCeo.proposals.haCommand")}: ${haCommand.command}`}
                mono
                testId={`resident-ceo-proposal-command-${proposal.proposalId}`}
              />
              <StatusTag
                tone={riskTierTone(haCommand.riskTier)}
                label={haCommand.riskTier ?? "unclassified"}
                mono
              />
            </>
          ) : null}
          <strong className="min-w-0 flex-1 ui-body font-semibold text-text">{proposal.proposedTitle}</strong>
          <span
            className="font-mono ui-micro text-text-faint"
            title={formatTime(proposal.createdAt, { style: "date-time-seconds" }) ?? proposal.createdAt}
          >
            {formatListTime(proposal.createdAt)}
          </span>
        </div>

        <p className="mt-1.5 ui-meta text-text-muted">{proposal.summary}</p>

        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono ui-micro text-text-faint">
          <span>
            {t("residentCeo.proposals.from")}: <span className="text-text">{proposal.fromPersonId}</span>
          </span>
          {haCommand ? (
            <>
              <span data-testid={`resident-ceo-proposal-trust-${proposal.proposalId}`}>
                {t("residentCeo.proposals.senderTrust")}: <span className="text-text">{haCommand.senderTrust}</span>
              </span>
              {haCommand.targetRef ? (
                <span>
                  {t("residentCeo.proposals.targetRef")}: <span className="text-text">{haCommand.targetRef}</span>
                </span>
              ) : null}
            </>
          ) : null}
          <span>
            {t("residentCeo.peerRequestRef")}: {proposal.peerRequestId}
          </span>
          {resolvedWorkId ? (
            <span>
              {t("residentCeo.proposals.work")}:{" "}
              <EntityRefLink entityRef={entityRefOf("task", resolvedWorkId)} onNavigate={onNavigateEntity}>
                {resolvedWorkId}
              </EntityRefLink>
            </span>
          ) : null}
          {proposal.proposedAgentId ? (
            <span>
              {t("residentCeo.proposals.agent")}:{" "}
              <EntityRefLink entityRef={entityRefOf("agent", proposal.proposedAgentId)} onNavigate={onNavigateEntity}>
                {proposal.proposedAgentId}
              </EntityRefLink>
            </span>
          ) : null}
          {targetNode ? (
            <span data-testid={`resident-ceo-proposal-node-${proposal.proposalId}`}>
              {t("residentCeo.proposals.targetNode")}: <span className="text-text">{targetNode}</span>
            </span>
          ) : null}
          {gateLabel ? (
            <StatusTag
              tone={proposal.gateVerdict?.selected === "approve_low_risk" ? "done" : "wait"}
              label={`${t("residentCeo.proposals.gateVerdict")}: ${gateLabel}`}
              mono
              testId={`resident-ceo-proposal-gate-${proposal.proposalId}`}
            />
          ) : null}
        </div>

        {haCommand && Object.keys(haCommand.args).length > 0 ? (
          <p
            data-testid={`resident-ceo-proposal-args-${proposal.proposalId}`}
            className="mt-1.5 break-all rounded bg-surface px-2 py-1 font-mono ui-micro text-text-muted"
          >
            {t("residentCeo.proposals.commandArgs")}: {formatArgsPreview(haCommand.args)}
          </p>
        ) : null}

        {proposal.rationale ? (
          <p className="mt-1.5 ui-micro text-text-muted">
            <span className="font-semibold text-text-faint">{t("residentCeo.proposals.rationale")}: </span>
            {proposal.rationale}
          </p>
        ) : null}

        {haCommand?.resultRef ? (
          <p className="mt-1.5 font-mono ui-micro text-text-muted">
            {t("residentCeo.proposals.resultRef")}: {haCommand.resultRef}
            {haCommand.receiptOutcome ? ` (${haCommand.receiptOutcome})` : ""}
          </p>
        ) : null}

        {proposal.promotedTaskId ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 ui-micro text-text-muted">
            <span>{t("residentCeo.proposals.promotedTask")}:</span>
            <EntityRefLink entityRef={entityRefOf("task", proposal.promotedTaskId)} onNavigate={onNavigateEntity}>
              {entityRefOf("task", proposal.promotedTaskId)}
            </EntityRefLink>
          </div>
        ) : null}

        {proposal.rejectionReason ? (
          <p className="mt-1.5 ui-micro text-text-faint">
            {t("residentCeo.proposals.rejectionReason")}: {proposal.rejectionReason}
          </p>
        ) : null}

        {proposal.dispatchError ? (
          <p className="mt-1.5 ui-micro text-danger">
            {t("residentCeo.proposals.dispatchError")}: {proposal.dispatchError}
          </p>
        ) : null}

        {isPending ? (
          <div className="mt-2.5 flex flex-col gap-2 border-t border-border pt-2">
            {needsWorkId && !resolvedWorkId ? (
              <div className="flex items-center gap-2">
                <TextInput
                  label={t("residentCeo.proposals.work")}
                  placeholder={t("residentCeo.proposals.workIdPlaceholder")}
                  value={workInputValue}
                  mono
                  onChange={(value) => setWorkOverrides((prev) => ({ ...prev, [proposal.proposalId]: value }))}
                  testId={`resident-ceo-proposal-work-input-${proposal.proposalId}`}
                />
              </div>
            ) : null}

            {isRejectingThis ? (
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-[220px] flex-1">
                  <TextInput
                    label={t("residentCeo.proposals.rejectReasonLabel")}
                    placeholder={t("residentCeo.proposals.rejectReasonPlaceholder")}
                    value={rejectReason}
                    onChange={(value) => setRejectDrafts((prev) => ({ ...prev, [proposal.proposalId]: value }))}
                    testId={`resident-ceo-reject-reason-${proposal.proposalId}`}
                  />
                </div>
                <Button
                  variant="danger"
                  size="sm"
                  loading={rejectingId === proposal.proposalId}
                  disabled={busy || rejectReason.trim().length === 0}
                  testId={`resident-ceo-confirm-reject-${proposal.proposalId}`}
                  onClick={() => {
                    onReject({ proposalId: proposal.proposalId, reason: rejectReason.trim() });
                    setOpenRejectId(null);
                  }}
                >
                  {t("residentCeo.proposals.confirmReject")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setOpenRejectId(null)}>
                  {t("residentCeo.proposals.cancelReject")}
                </Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  loading={approvingId === proposal.proposalId}
                  disabled={busy || (needsWorkId && workInputValue.trim().length === 0)}
                  testId={`resident-ceo-approve-${proposal.proposalId}`}
                  onClick={() =>
                    onApprove({
                      proposalId: proposal.proposalId,
                      ...(needsWorkId && workInputValue.trim() ? { workId: workInputValue.trim() } : {}),
                    })
                  }
                >
                  {t("residentCeo.proposals.approve")}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={busy}
                  testId={`resident-ceo-reject-${proposal.proposalId}`}
                  onClick={() => setOpenRejectId(proposal.proposalId)}
                >
                  {t("residentCeo.proposals.reject")}
                </Button>
              </div>
            )}
          </div>
        ) : null}
      </article>
    );
  };

  const recentAudit = [...actionAudit].reverse();

  return (
    <div data-testid="resident-ceo-proposals-panel" className="shrink-0 border-b border-border px-5 pt-3 pb-2">
      {pending.length > 0 ? (
        <Section
          variant="hero"
          title={t("residentCeo.proposals.pendingTitle")}
          count={pending.length}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              {settled.length > 0 ? (
                <Button variant="ghost" size="sm" onClick={() => setShowSettled((prev) => !prev)}>
                  {t("residentCeo.proposals.historyToggle", { count: settled.length })}
                </Button>
              ) : null}
              {recentAudit.length > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  testId="resident-ceo-audit-toggle"
                  onClick={() => setShowAudit((prev) => !prev)}
                >
                  {t("residentCeo.audit.toggle", { count: recentAudit.length })}
                </Button>
              ) : null}
            </div>
          }
        >
          <div className="flex flex-col gap-2">{pending.map(renderCard)}</div>
        </Section>
      ) : (
        <div className="flex flex-wrap items-center gap-2 py-0.5">
          {settled.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              testId="resident-ceo-settled-proposals-toggle"
              onClick={() => setShowSettled((prev) => !prev)}
            >
              {t("residentCeo.proposals.historyToggle", { count: settled.length })}
            </Button>
          ) : null}
          {recentAudit.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              testId="resident-ceo-audit-toggle"
              onClick={() => setShowAudit((prev) => !prev)}
            >
              {t("residentCeo.audit.toggle", { count: recentAudit.length })}
            </Button>
          ) : null}
        </div>
      )}

      {showSettled && settled.length > 0 ? (
        <div className="mt-2 flex flex-col gap-2 pb-1" data-testid="resident-ceo-settled-proposals">
          {settled.map(renderCard)}
        </div>
      ) : null}

      {showAudit && recentAudit.length > 0 ? (
        <div
          className="mt-2 flex max-h-56 flex-col gap-1.5 overflow-y-auto border-t border-border pt-2 pb-1"
          data-testid="resident-ceo-action-audit"
        >
          {recentAudit.map((entry) => (
            <div
              key={entry.auditId}
              data-testid={`resident-ceo-audit-row-${entry.auditId}`}
              className="flex flex-wrap items-center gap-2 rounded border border-border bg-surface px-2.5 py-1.5 font-mono ui-micro"
            >
              <StatusTag tone={auditOutcomeTone(entry.outcome)} label={entry.outcome} />
              <span className="font-semibold text-text">{entry.commandKind ?? entry.actionKind}</span>
              {entry.riskTier ? <StatusTag tone={riskTierTone(entry.riskTier)} label={entry.riskTier} mono /> : null}
              <span className="text-text-muted">{entry.actorPersonId}</span>
              {entry.senderTrust ? <span className="text-text-faint">({entry.senderTrust})</span> : null}
              {entry.targetRef ? <span className="text-text-faint">{entry.targetRef}</span> : null}
              <span className="min-w-0 flex-1 truncate text-text-muted" title={entry.detail}>
                {entry.detail}
              </span>
              <span
                className="text-text-faint"
                title={formatTime(entry.recordedAt, { style: "date-time-seconds" }) ?? entry.recordedAt}
              >
                {formatListTime(entry.recordedAt)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
