import { useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useStickToBottom } from "use-stick-to-bottom";
import { ArrowDown } from "@phosphor-icons/react";
import { agentRuntimeClient, runtimeQueryKeys } from "../../agent-runtime-client.ts";
import { sessionDispatchIdOf } from "../../sessions-model.ts";
import { SessionTranscript } from "../../components/sessions/SessionTranscript.tsx";
import { useEntryMotion } from "../../motion-config.tsx";
import type { ResidentCeoHistoryEntryRead, ResidentCeoWakeCause } from "../../api-client.ts";
import { t } from "../../i18n/index.tsx";
import { formatListTime, formatTime } from "../../model/time.ts";
import { EntityRefLink, entityRefOf } from "../../components/EntityRefLink.tsx";
import { MarkdownDocument } from "../../components/MarkdownDocument.tsx";
import { Button } from "../../components/primitives/Button.tsx";
import { Empty } from "../../components/primitives/Empty.tsx";
import { KV, KVRow } from "../../components/primitives/Fields.tsx";
import { StatusTag, type StatusTone } from "../../components/primitives/StatusTag.tsx";

export type ResidentCeoTimelineFilter = "conversations" | ResidentCeoWakeCause | "all";

function wakeStatusTone(status: ResidentCeoHistoryEntryRead["status"]): StatusTone {
  switch (status) {
    case "running":
      return "active";
    case "succeeded":
      return "done";
    case "failed":
      return "bad";
  }
}

function causeLabel(cause: ResidentCeoWakeCause): string {
  switch (cause) {
    case "human-chat":
      return t("residentCeo.cause.humanChat");
    case "peer-request":
      return t("residentCeo.cause.peerRequest");
    case "delegation":
      return t("residentCeo.cause.delegation");
    case "heartbeat":
      return t("residentCeo.cause.heartbeat");
  }
}

export function matchesResidentCeoTimelineFilter(
  cause: ResidentCeoWakeCause,
  filter: ResidentCeoTimelineFilter,
): boolean {
  if (filter === "conversations") return cause !== "heartbeat";
  if (filter === "all") return true;
  return cause === filter;
}

function ExecutionDetails({
  entry,
  onNavigateEntity,
}: {
  readonly entry: ResidentCeoHistoryEntryRead;
  readonly onNavigateEntity: (ref: string) => void;
}) {
  const exec = entry.execution;
  const tokenSummary =
    exec?.totalTokens !== undefined
      ? `${exec.totalTokens} (in ${exec.inputTokens ?? 0} / out ${exec.outputTokens ?? 0})`
      : null;

  return (
    <div
      data-testid={`resident-ceo-entry-details-${entry.wakeId}`}
      className="mt-2 rounded border border-border bg-surface px-3 py-2"
    >
      <KV>
        <KVRow name={t("residentCeo.detail.wakeId")}>
          <span className="font-mono">{entry.wakeId}</span>
        </KVRow>
        {entry.delegationId ? (
          <KVRow name={t("residentCeo.detail.delegationId")}>
            <span className="font-mono">{entry.delegationId}</span>
          </KVRow>
        ) : null}
        {entry.runtimeSessionId ? (
          <KVRow name={t("residentCeo.detail.session")}>
            <EntityRefLink entityRef={entityRefOf("session", entry.runtimeSessionId)} onNavigate={onNavigateEntity}>
              {entry.runtimeSessionId}
            </EntityRefLink>
          </KVRow>
        ) : null}
        {exec?.runtimeInstanceId || exec?.model ? (
          <KVRow name={t("residentCeo.detail.model")}>
            <span className="font-mono">{[exec.runtimeInstanceId, exec.model].filter(Boolean).join(" · ")}</span>
          </KVRow>
        ) : null}
        {exec?.permissionMode ? (
          <KVRow name={t("residentCeo.detail.permission")}>
            <span className="font-mono">{exec.permissionMode}</span>
          </KVRow>
        ) : null}
        {exec?.toolCallCount !== undefined ? (
          <KVRow name={t("residentCeo.detail.tools")}>
            <span className="font-mono tabular-nums">{exec.toolCallCount}</span>
          </KVRow>
        ) : null}
        {tokenSummary ? (
          <KVRow name={t("residentCeo.detail.tokens")}>
            <span className="font-mono tabular-nums">{tokenSummary}</span>
          </KVRow>
        ) : null}
        {entry.completedAt ? (
          <KVRow name={t("residentCeo.detail.completedAt")}>
            {formatTime(entry.completedAt, { style: "date-time-seconds" }) ?? entry.completedAt}
          </KVRow>
        ) : null}
        {entry.detail ? <KVRow name={t("residentCeo.detail.diagnostic")}>{entry.detail}</KVRow> : null}
      </KV>
    </div>
  );
}

function RunningTurn({
  repoId,
  sessionId,
  onSettled,
}: {
  readonly repoId: string;
  readonly sessionId: string | null;
  readonly onSettled: () => void;
}) {
  const sessionQuery = useQuery({
    queryKey: runtimeQueryKeys.session(repoId, sessionId ?? ""),
    enabled: Boolean(sessionId),
    queryFn: () => agentRuntimeClient.session(repoId, sessionId!),
    refetchInterval: (query) => (query.state.data?.session.lifecycle?.dispatchId ? false : 2_000),
  });
  const session = sessionQuery.data?.session;
  const dispatchId = session?.lifecycle?.dispatchId ?? sessionDispatchIdOf(session, null);
  if (dispatchId)
    return <SessionTranscript repoId={repoId} dispatchId={dispatchId} live embedded onSettled={onSettled} />;
  return (
    <p className="mt-2 ui-meta text-text-muted">{sessionQuery.error?.message ?? t("residentCeo.waitingForStream")}</p>
  );
}

function ExternalPrompt({ text }: { readonly text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 400 || text.split("\n", 7).length > 6;
  return (
    <>
      {long && (
        <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
          {t(expanded ? "residentCeo.hidePrompt" : "residentCeo.showPrompt")}
        </Button>
      )}
      {(!long || expanded) && (
        <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] ui-meta text-text-muted">{text}</p>
      )}
    </>
  );
}

export function ResidentCeoTimeline({
  repoId,
  sentAt,
  pendingMessage,
  onSettled,
  onCancel,
  cancelling,
  entries,
  filter,
  configured,
  hasMore,
  loadingOlder,
  hasLoadedOlder,
  loadOlderError,
  onFilterChange,
  onLoadOlder,
  onNavigateEntity,
}: {
  readonly repoId: string;
  readonly sentAt: number;
  readonly pendingMessage: string | null;
  readonly onSettled: () => void;
  readonly onCancel: (id: string) => void;
  readonly cancelling: string | null;
  readonly entries: readonly ResidentCeoHistoryEntryRead[];
  readonly filter: ResidentCeoTimelineFilter;
  readonly configured: boolean;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly hasLoadedOlder: boolean;
  readonly loadOlderError: string | null;
  readonly onFilterChange: (next: ResidentCeoTimelineFilter) => void;
  readonly onLoadOlder: () => void;
  readonly onNavigateEntity: (ref: string) => void;
}) {
  const [expandedDetails, setExpandedDetails] = useState<Readonly<Record<string, boolean>>>(() => ({}));
  const [expandedHeartbeats, setExpandedHeartbeats] = useState<Readonly<Record<string, boolean>>>(() => ({}));
  const { enabled, reduced } = useEntryMotion();
  const animation = enabled && !reduced ? "smooth" : "instant";
  const { scrollRef, contentRef, isAtBottom, scrollToBottom, stopScroll } = useStickToBottom({
    initial: "instant",
    resize: animation,
  });
  const pendingAnchorRef = useRef<{ element: HTMLElement; offset: number } | null>(null);
  const visible = entries.filter((item) => matchesResidentCeoTimelineFilter(item.cause, filter));

  useLayoutEffect(() => {
    if (!sentAt) return;
    pendingAnchorRef.current = null;
    void scrollToBottom("instant");
  }, [sentAt, scrollToBottom]);

  // Only compensate for prepended rows. Live output can grow below the anchor during the read.
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor || loadingOlder) return;
    pendingAnchorRef.current = null;
    if (scrollRef.current && anchor.element.isConnected) {
      scrollRef.current.scrollTop += anchor.element.offsetTop - anchor.offset;
    }
  }, [entries, loadingOlder, scrollRef]);

  const triggerLoadOlder = () => {
    if (!hasMore || loadingOlder || pendingAnchorRef.current) return;
    const element = contentRef.current?.querySelector("article");
    if (element) {
      stopScroll();
      pendingAnchorRef.current = { element, offset: element.offsetTop };
    }
    onLoadOlder();
  };

  const toggleDetail = (wakeId: string) => {
    setExpandedDetails((prev) => ({ ...prev, [wakeId]: !prev[wakeId] }));
  };

  const toggleHeartbeat = (wakeId: string) => {
    setExpandedHeartbeats((prev) => ({ ...prev, [wakeId]: !prev[wakeId] }));
  };

  const filterButtons: readonly { readonly id: ResidentCeoTimelineFilter; readonly label: string }[] = [
    { id: "conversations", label: t("residentCeo.filter.conversations") },
    { id: "human-chat", label: t("residentCeo.filter.humanChat") },
    { id: "peer-request", label: t("residentCeo.filter.peerRequest") },
    { id: "delegation", label: t("residentCeo.filter.delegation") },
    { id: "heartbeat", label: t("residentCeo.filter.heartbeat") },
    { id: "all", label: t("residentCeo.filter.all") },
  ];

  const content = (
    <div ref={contentRef} className="relative flex min-w-0 flex-col gap-3 px-5 py-4">
      {hasMore || (hasLoadedOlder && visible.length > 0) || loadOlderError ? (
        <div data-testid="resident-ceo-load-older-bar" className="flex flex-col items-center gap-1 pb-1">
          {hasMore ? (
            <Button
              size="sm"
              variant="plain"
              loading={loadingOlder}
              testId="resident-ceo-load-older"
              onClick={triggerLoadOlder}
            >
              {loadingOlder ? t("residentCeo.loadingOlder") : t("residentCeo.loadOlder")}
            </Button>
          ) : hasLoadedOlder ? (
            <span data-testid="resident-ceo-history-start" className="ui-micro text-text-faint">
              {t("residentCeo.historyStart")}
            </span>
          ) : null}
          {loadOlderError ? (
            <span data-testid="resident-ceo-load-older-error" className="ui-micro text-danger">
              {t("residentCeo.loadOlderFailed")}: {loadOlderError}
            </span>
          ) : null}
        </div>
      ) : null}

      {visible.length === 0 && !pendingMessage ? (
        <Empty>{configured ? t("residentCeo.emptyHistory") : t("residentCeo.notConfiguredHint")}</Empty>
      ) : (
        visible.map((entry) => {
          const timeLabel = formatListTime(entry.requestedAt);
          const fullTime = formatTime(entry.requestedAt, { style: "date-time-seconds" }) ?? entry.requestedAt;

          if (entry.cause === "heartbeat") {
            const isOpen = Boolean(expandedHeartbeats[entry.wakeId]);
            const compactNote = entry.detail ?? entry.responseText ?? entry.requestText ?? "";
            return (
              <article
                key={entry.wakeId}
                data-testid={`resident-ceo-heartbeat-${entry.wakeId}`}
                data-entry-cause="heartbeat"
                className="rounded border border-border/80 bg-surface/60 px-3 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-2 ui-micro text-text-faint">
                  <StatusTag tone="neutral" label={causeLabel("heartbeat")} tip={t("residentCeo.heartbeatHint")} />
                  <StatusTag tone={wakeStatusTone(entry.status)} label={t(`residentCeo.wakeStatus.${entry.status}`)} />
                  <span className="min-w-0 flex-1 truncate text-text-muted">{compactNote}</span>
                  <span className="font-mono" title={fullTime}>
                    {timeLabel}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    testId={`resident-ceo-heartbeat-toggle-${entry.wakeId}`}
                    onClick={() => toggleHeartbeat(entry.wakeId)}
                  >
                    {isOpen ? t("residentCeo.collapseHeartbeat") : t("residentCeo.expandHeartbeat")}
                  </Button>
                </div>
                {isOpen ? (
                  <div className="mt-2 space-y-2 border-t border-border/70 pt-2">
                    {entry.responseText ? (
                      <div className="prose-harness break-words ui-meta text-text" data-layout="single">
                        <MarkdownDocument content={entry.responseText} />
                      </div>
                    ) : null}
                    <ExecutionDetails entry={entry} onNavigateEntity={onNavigateEntity} />
                  </div>
                ) : null}
              </article>
            );
          }

          const detailsOpen = Boolean(expandedDetails[entry.wakeId]);
          const isPeer = entry.cause === "peer-request";
          const isDelegation = entry.cause === "delegation";
          const externalCaller = entry.caller
            ? `${entry.caller.id} (${entry.caller.kind})`
            : (entry.fromPersonId ?? null);
          const externalRefId = isPeer ? entry.peerRequestId : entry.delegationId;

          return (
            <article
              key={entry.wakeId}
              data-testid={`resident-ceo-entry-${entry.wakeId}`}
              data-entry-cause={entry.cause}
              className="flex flex-col gap-2"
            >
              {isPeer || isDelegation ? (
                <div className="rounded-md border border-border-strong bg-surface px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-2 ui-micro">
                    <StatusTag tone={isDelegation ? "active" : "wait"} label={causeLabel(entry.cause)} />
                    {externalCaller ? (
                      <span className="font-mono text-text">
                        {t("residentCeo.peerFrom")}: {externalCaller}
                      </span>
                    ) : null}
                    {externalRefId ? <span className="font-mono text-text-faint">{externalRefId}</span> : null}
                    <span className="ml-auto font-mono text-text-faint" title={fullTime}>
                      {timeLabel}
                    </span>
                  </div>
                  {entry.peerSummary ? <p className="mt-1 ui-body font-medium text-text">{entry.peerSummary}</p> : null}
                  {entry.requestText && entry.requestText !== entry.peerSummary ? (
                    <ExternalPrompt text={entry.requestText} />
                  ) : null}
                </div>
              ) : entry.requestText ? (
                <div className="ml-auto max-w-[82%] rounded-md border border-accent/35 bg-accent/10 px-3.5 py-2">
                  <div className="mb-1 flex items-center justify-between gap-3 ui-micro text-text-faint">
                    <span className="font-semibold text-text">{t("residentCeo.ownerLabel")}</span>
                    <span className="font-mono" title={fullTime}>
                      {timeLabel}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap break-words ui-body text-text">{entry.requestText}</p>
                </div>
              ) : null}

              <div className="max-w-[90%] rounded-md border border-border bg-surface-raised px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-2 ui-micro">
                  <span className="font-semibold text-text">{t("residentCeo.ceoLabel")}</span>
                  <StatusTag tone={wakeStatusTone(entry.status)} label={t(`residentCeo.wakeStatus.${entry.status}`)} />
                  {entry.proposalId ? (
                    <StatusTag tone="wait" label={`${t("residentCeo.linkedProposal")}: ${entry.proposalId}`} mono />
                  ) : null}
                  {entry.execution?.toolCallCount ? (
                    <span className="font-mono text-text-faint">
                      {t("residentCeo.detail.tools")}: {entry.execution.toolCallCount}
                    </span>
                  ) : null}
                  {entry.status === "running" && entry.delegationId ? (
                    <Button
                      size="sm"
                      loading={cancelling === entry.delegationId}
                      onClick={() => onCancel(entry.delegationId!)}
                    >
                      {t("residentCeo.cancelTurn")}
                    </Button>
                  ) : null}
                  <div className="ml-auto">
                    <Button
                      size="sm"
                      variant="ghost"
                      testId={`resident-ceo-entry-details-toggle-${entry.wakeId}`}
                      onClick={() => toggleDetail(entry.wakeId)}
                    >
                      {detailsOpen ? t("residentCeo.hideDetails") : t("residentCeo.showDetails")}
                    </Button>
                  </div>
                </div>
                {entry.status === "failed" && entry.errorCode ? (
                  <p className="mt-2 break-words ui-meta text-danger">
                    {t("residentCeo.errorCode")} <code>{entry.errorCode}</code>
                  </p>
                ) : null}
                {entry.status === "running" ? (
                  <RunningTurn repoId={repoId} sessionId={entry.runtimeSessionId} onSettled={onSettled} />
                ) : entry.responseText ? (
                  <div
                    data-testid={`resident-ceo-entry-response-${entry.wakeId}`}
                    className="prose-harness mt-2 break-words ui-body text-text"
                    data-layout="single"
                  >
                    <MarkdownDocument content={entry.responseText} />
                  </div>
                ) : entry.detail ? (
                  <p className="mt-2 whitespace-pre-wrap break-words ui-meta text-danger">{entry.detail}</p>
                ) : null}
                {detailsOpen ? <ExecutionDetails entry={entry} onNavigateEntity={onNavigateEntity} /> : null}
              </div>
            </article>
          );
        })
      )}
      {pendingMessage && matchesResidentCeoTimelineFilter("human-chat", filter) && (
        <div role="status" className="ml-auto max-w-[82%] rounded-md border border-accent/35 bg-accent/10 px-3.5 py-2">
          <span className="ui-micro text-text-muted">{t("residentCeo.sending")}</span>
          <p className="whitespace-pre-wrap break-words ui-body text-text">{pendingMessage}</p>
        </div>
      )}
    </div>
  );

  return (
    <div data-testid="resident-ceo-timeline-region" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-5 py-2">
        <span className="mr-1 ui-micro font-semibold text-text-faint">{t("residentCeo.conversation")}</span>
        {filterButtons.map((item) => (
          <Button
            key={item.id}
            size="sm"
            variant={filter === item.id ? "primary" : "ghost"}
            tip={item.id === "heartbeat" ? t("residentCeo.heartbeatHint") : undefined}
            testId={`resident-ceo-filter-${item.id}`}
            onClick={() => onFilterChange(item.id)}
          >
            {item.label}
            {filter === item.id ? (
              <span className="font-mono tabular-nums opacity-75">
                {visible.length}
                {hasMore ? "+" : ""}
              </span>
            ) : null}
          </Button>
        ))}
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          data-testid="resident-ceo-timeline"
          className="h-full overflow-auto [overflow-anchor:none]"
          onScroll={(event) => {
            const el = event.currentTarget;
            if (
              el.scrollTop <= 48 &&
              el.scrollHeight > el.clientHeight &&
              hasMore &&
              !loadingOlder &&
              !loadOlderError
            ) {
              triggerLoadOlder();
            }
          }}
        >
          {content}
        </div>
        {!isAtBottom && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-sm bg-surface-raised shadow-sm">
            <Button size="sm" testId="resident-ceo-scroll-bottom" onClick={() => void scrollToBottom(animation)}>
              <ArrowDown aria-hidden />
              {t("residentCeo.scrollBottom")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
