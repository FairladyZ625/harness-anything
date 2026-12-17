import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  harnessClient,
  type ResidentCeoConfigureInput,
  type ResidentCeoHistoryCauseFilter,
  type ResidentCeoHistoryEntryRead,
} from "../api-client.ts";
import { agentEntityClient, isAvailableAgentEntityRow } from "../agent-entity-client.ts";
import { decisionProviderClient } from "../decision-provider-client.ts";
import { runtimeInstanceClient } from "../runtime-instance-client.ts";
import { t } from "../i18n/index.tsx";
import { PageHeader } from "../components/primitives/PageHeader.tsx";
import { Button } from "../components/primitives/Button.tsx";
import { ActionError } from "../components/runtime/ActionError.tsx";
import { ResidentCeoStatusBar } from "./resident-ceo/ResidentCeoStatusBar.tsx";
import { ResidentCeoProposalsPanel } from "./resident-ceo/ResidentCeoProposalsPanel.tsx";
import {
  ResidentCeoTimeline,
  matchesResidentCeoTimelineFilter,
  type ResidentCeoTimelineFilter,
} from "./resident-ceo/ResidentCeoTimeline.tsx";
import { ResidentCeoConfigDrawer } from "./resident-ceo/ResidentCeoConfigDrawer.tsx";

const NOOP_NAVIGATE = (): void => undefined;
const RESIDENT_CEO_HISTORY_PAGE_LIMIT = 40;

function causeParamForFilter(filter: ResidentCeoTimelineFilter): ResidentCeoHistoryCauseFilter | undefined {
  return filter === "conversations" ? undefined : filter;
}

function mergePaginatedHistory(
  olderEntries: readonly ResidentCeoHistoryEntryRead[],
  latestEntries: readonly ResidentCeoHistoryEntryRead[],
): readonly ResidentCeoHistoryEntryRead[] {
  if (olderEntries.length === 0) return latestEntries;
  const latestByWakeId = new Map<string, ResidentCeoHistoryEntryRead>();
  for (const entry of latestEntries) latestByWakeId.set(entry.wakeId, entry);
  const seen = new Set<string>();
  const merged: ResidentCeoHistoryEntryRead[] = [];
  for (const entry of olderEntries) {
    if (seen.has(entry.wakeId)) continue;
    seen.add(entry.wakeId);
    merged.push(latestByWakeId.get(entry.wakeId) ?? entry);
  }
  for (const entry of latestEntries) {
    if (seen.has(entry.wakeId)) continue;
    seen.add(entry.wakeId);
    merged.push(entry);
  }
  return merged;
}

function historyEntryMatches(a: ResidentCeoHistoryEntryRead, b: ResidentCeoHistoryEntryRead): boolean {
  return (
    a === b ||
    (a.wakeId === b.wakeId &&
      a.status === b.status &&
      a.completedAt === b.completedAt &&
      a.runtimeSessionId === b.runtimeSessionId &&
      a.requestText === b.requestText &&
      a.responseText === b.responseText &&
      a.detail === b.detail &&
      a.proposalId === b.proposalId &&
      a.execution?.toolCallCount === b.execution?.toolCallCount &&
      a.execution?.totalTokens === b.execution?.totalTokens)
  );
}

function historyListsEqual(
  left: readonly ResidentCeoHistoryEntryRead[],
  right: readonly ResidentCeoHistoryEntryRead[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (!historyEntryMatches(left[i]!, right[i]!)) return false;
  }
  return true;
}

export function ResidentCeoView(props: { readonly repoId: string; readonly onNavigateEntity?: (ref: string) => void }) {
  return <ResidentCeoConversation key={props.repoId} {...props} />;
}

function ResidentCeoConversation({
  repoId,
  onNavigateEntity = NOOP_NAVIGATE,
}: {
  readonly repoId: string;
  readonly onNavigateEntity?: (ref: string) => void;
}) {
  const queryClient = useQueryClient();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [configSavedNotice, setConfigSavedNotice] = useState(false);
  const [message, setMessage] = useState("");
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [filter, setFilter] = useState<ResidentCeoTimelineFilter>("conversations");
  const [olderState, setOlderState] = useState<{
    readonly scopeKey: string;
    readonly entries: readonly ResidentCeoHistoryEntryRead[];
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly loaded: boolean;
  }>(() => ({ scopeKey: "", entries: [], nextCursor: null, hasMore: false, loaded: false }));

  const profileQuery = useQuery({
    queryKey: ["resident-ceo", repoId],
    queryFn: () => harnessClient.getResidentCeo({ repoId }),
    refetchInterval: (query) => (query.state.data?.profile?.status === "running" ? 5_000 : false),
  });
  const profile = profileQuery.data?.profile ?? null;
  const isRunning = profile?.status === "running";

  const causeParam = causeParamForFilter(filter);
  const historyScopeKey = `${repoId}:${filter}`;
  const activeScopeKeyRef = useRef(historyScopeKey);
  activeScopeKeyRef.current = historyScopeKey;

  const historyQuery = useQuery({
    queryKey: ["resident-ceo-history", repoId, filter],
    queryFn: () =>
      harnessClient.getResidentCeoHistory({
        repoId,
        limit: RESIDENT_CEO_HISTORY_PAGE_LIMIT,
        ...(causeParam === undefined ? {} : { cause: causeParam }),
      }),
    refetchInterval: (query) =>
      query.state.data?.history.some((entry) => entry.status === "running") ? 2_000 : isRunning ? 5_000 : false,
  });

  const proposalsQuery = useQuery({
    queryKey: ["resident-ceo-proposals", repoId],
    queryFn: () => harnessClient.listResidentCeoProposals({ repoId }),
    refetchInterval: isRunning ? 5_000 : false,
  });

  const instanceQuery = useQuery({
    queryKey: ["runtime-instances", "machine", repoId],
    queryFn: () => runtimeInstanceClient.list(repoId),
  });

  const agentsQuery = useQuery({
    queryKey: ["agent-entities", repoId],
    queryFn: () => agentEntityClient.listAgents(repoId),
    enabled: settingsOpen,
  });

  const decisionProvidersQuery = useQuery({
    queryKey: ["decision-providers"],
    queryFn: () => decisionProviderClient.list(),
    enabled: settingsOpen,
  });

  const instances = instanceQuery.data?.instances.filter((instance) => instance.enabled) ?? [];
  const agentIds = (agentsQuery.data ?? [])
    .filter(isAvailableAgentEntityRow)
    .map((row) => row.id)
    .sort();
  const decisionProviders = (decisionProvidersQuery.data ?? []).filter((item) => item.enabled);

  const activeOlder = olderState.scopeKey === historyScopeKey ? olderState : null;
  const queriedHistory = historyQuery.data?.history;
  const latestHistory = queriedHistory ?? profile?.history ?? [];
  const hasLoadedOlderForScope = olderState.loaded && olderState.scopeKey === historyScopeKey;
  const history = mergePaginatedHistory(activeOlder?.entries ?? [], latestHistory);
  const effectiveNextCursor = activeOlder?.loaded ? activeOlder.nextCursor : (historyQuery.data?.nextCursor ?? null);
  const effectiveHasMore = Boolean(
    (activeOlder?.loaded ? activeOlder.hasMore : historyQuery.data?.hasMore) && effectiveNextCursor !== null,
  );
  const proposals = proposalsQuery.data?.proposals ?? profile?.proposals ?? [];
  const pendingProposalCount = proposals.filter((item) => item.status === "pending_approval").length;

  useEffect(() => {
    setOlderState((prev) =>
      prev.scopeKey === "" && !prev.loaded
        ? prev
        : { scopeKey: "", entries: [], nextCursor: null, hasMore: false, loaded: false },
    );
  }, [historyScopeKey]);

  useEffect(() => {
    if (!hasLoadedOlderForScope || !queriedHistory) return;
    setOlderState((prev) => {
      if (!prev.loaded || prev.scopeKey !== historyScopeKey) return prev;
      const merged = mergePaginatedHistory(prev.entries, queriedHistory);
      if (historyListsEqual(prev.entries, merged)) return prev;
      return { ...prev, entries: merged };
    });
  }, [hasLoadedOlderForScope, queriedHistory, historyScopeKey]);

  const refreshAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["resident-ceo", repoId] });
    void queryClient.invalidateQueries({ queryKey: ["resident-ceo-history", repoId] });
    void queryClient.invalidateQueries({ queryKey: ["resident-ceo-proposals", repoId] });
  }, [queryClient, repoId]);

  const loadOlder = useMutation({
    mutationFn: async (input: {
      readonly scopeKey: string;
      readonly cursor: string;
      readonly bridgeEntries: readonly ResidentCeoHistoryEntryRead[];
      readonly cause?: ResidentCeoHistoryCauseFilter;
    }) => ({
      scopeKey: input.scopeKey,
      bridgeEntries: input.bridgeEntries,
      page: await harnessClient.getResidentCeoHistory({
        repoId,
        limit: RESIDENT_CEO_HISTORY_PAGE_LIMIT,
        ...(input.cause === undefined ? {} : { cause: input.cause }),
        cursor: input.cursor,
      }),
    }),
    onSuccess: ({ scopeKey, bridgeEntries, page }) => {
      if (scopeKey !== activeScopeKeyRef.current) return;
      setOlderState((prev) => {
        const priorEntries = prev.scopeKey === scopeKey ? prev.entries : [];
        const retainedHead = mergePaginatedHistory(bridgeEntries, priorEntries);
        return {
          scopeKey,
          entries: mergePaginatedHistory(page.history, retainedHead),
          nextCursor: page.nextCursor ?? null,
          hasMore: Boolean(page.hasMore && page.nextCursor),
          loaded: true,
        };
      });
    },
  });

  const handleLoadOlder = () => {
    if (loadOlder.isPending || !effectiveHasMore || effectiveNextCursor === null) return;
    loadOlder.mutate({
      scopeKey: historyScopeKey,
      cursor: effectiveNextCursor,
      bridgeEntries: history,
      ...(causeParam === undefined ? {} : { cause: causeParam }),
    });
  };

  const configure = useMutation({
    mutationFn: (input: ResidentCeoConfigureInput) => harnessClient.configureResidentCeo(input),
    onSuccess: () => {
      setConfigSavedNotice(true);
      refreshAll();
    },
  });

  const start = useMutation({
    mutationFn: () => harnessClient.startResidentCeo({ repoId }),
    onSuccess: refreshAll,
  });

  const stop = useMutation({
    mutationFn: () => harnessClient.stopResidentCeo({ repoId }),
    onSuccess: refreshAll,
  });

  const chat = useMutation({
    mutationFn: (draft: string) => harnessClient.chatResidentCeo({ repoId, message: draft.trim(), detach: true }),
    onSuccess: (receipt) => {
      queryClient.setQueryData(["resident-ceo", repoId], receipt);
      refreshAll();
    },
    onError: (_error, draft) => setMessage((current) => current || draft),
  });

  const cancel = useMutation({
    mutationFn: (delegationId: string) => harnessClient.cancelResidentCeoDelegation({ repoId, delegationId }),
    onSuccess: refreshAll,
  });

  const approve = useMutation({
    mutationFn: (input: { readonly proposalId: string; readonly workId?: string }) => {
      setApprovingId(input.proposalId);
      return harnessClient.approveResidentCeoProposal({ repoId, ...input });
    },
    onSettled: () => setApprovingId(null),
    onSuccess: refreshAll,
  });

  const reject = useMutation({
    mutationFn: (input: { readonly proposalId: string; readonly reason: string }) => {
      setRejectingId(input.proposalId);
      return harnessClient.rejectResidentCeoProposal({ repoId, ...input });
    },
    onSettled: () => setRejectingId(null),
    onSuccess: refreshAll,
  });

  const pageError =
    profileQuery.error ??
    historyQuery.error ??
    proposalsQuery.error ??
    instanceQuery.error ??
    start.error ??
    stop.error ??
    chat.error ??
    cancel.error ??
    approve.error ??
    reject.error;

  const busy =
    profile?.lastWake?.status === "running" ||
    history.some((entry) => entry.cause === "human-chat" && entry.status === "running");
  const canSend = isRunning && !busy && !chat.isPending && message.trim().length > 0;

  return (
    <section className="flex h-full min-h-0 w-full flex-col" data-testid="resident-ceo-view">
      <PageHeader
        title={t("residentCeo.title")}
        note={t("residentCeo.note")}
        actions={
          <>
            {isRunning ? (
              <Button size="sm" loading={stop.isPending} testId="resident-ceo-stop" onClick={() => stop.mutate()}>
                {t("residentCeo.stop")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={!profile}
                loading={start.isPending}
                testId="resident-ceo-start"
                onClick={() => start.mutate()}
              >
                {t("residentCeo.start")}
              </Button>
            )}
            <Button size="sm" variant="ghost" testId="resident-ceo-refresh" onClick={refreshAll}>
              {t("residentCeo.refresh")}
            </Button>
            <Button
              size="sm"
              variant={profile ? "plain" : "primary"}
              testId="resident-ceo-open-config"
              onClick={() => {
                setConfigSavedNotice(false);
                setSettingsOpen(true);
              }}
            >
              {t("residentCeo.openConfig")}
            </Button>
          </>
        }
      />

      <ResidentCeoStatusBar profile={profile} pendingProposalCount={pendingProposalCount} />

      {pageError ? (
        <div className="shrink-0 px-5 pt-2">
          <ActionError>{pageError.message}</ActionError>
        </div>
      ) : null}

      <ResidentCeoProposalsPanel
        proposals={proposals}
        actionAudit={profile?.actionAuditLog ?? []}
        defaultWorkId={profile?.defaultWorkId ?? null}
        approvingId={approvingId}
        rejectingId={rejectingId}
        onApprove={(input) => approve.mutate(input)}
        onReject={(input) => reject.mutate(input)}
        onNavigateEntity={onNavigateEntity}
      />

      <ResidentCeoTimeline
        key={historyScopeKey}
        repoId={repoId}
        sentAt={chat.submittedAt}
        pendingMessage={chat.isPending && !busy ? chat.variables.trim() : null}
        onSettled={refreshAll}
        onCancel={(id) => cancel.mutate(id)}
        cancelling={cancel.isPending ? cancel.variables : null}
        entries={history}
        filter={filter}
        configured={profile !== null}
        hasMore={effectiveHasMore}
        loadingOlder={loadOlder.isPending}
        hasLoadedOlder={Boolean(activeOlder?.loaded)}
        loadOlderError={
          loadOlder.error
            ? loadOlder.error instanceof Error
              ? loadOlder.error.message
              : String(loadOlder.error)
            : null
        }
        onFilterChange={(next) => {
          setFilter(next);
          loadOlder.reset();
          setOlderState({ scopeKey: "", entries: [], nextCursor: null, hasMore: false, loaded: false });
        }}
        onLoadOlder={handleLoadOlder}
        onNavigateEntity={onNavigateEntity}
      />

      <form
        data-testid="resident-ceo-composer"
        className="shrink-0 border-t border-border bg-surface/80 px-5 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSend) return;
          if (!matchesResidentCeoTimelineFilter("human-chat", filter)) setFilter("conversations");
          setMessage("");
          chat.mutate(message);
        }}
      >
        {profile && !isRunning ? <p className="mb-2 ui-micro text-text-faint">{t("residentCeo.stoppedHint")}</p> : null}
        <div className="flex items-center gap-2">
          <input
            className="min-w-0 flex-1 rounded-sm border border-border bg-surface px-3 py-1.5 ui-body text-text outline-none transition-colors hover:border-border-strong focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/20 disabled:opacity-50"
            value={message}
            disabled={!isRunning}
            onChange={(event) => setMessage(event.target.value)}
            placeholder={t("residentCeo.messagePlaceholder")}
            aria-label={t("residentCeo.sendMessage")}
          />
          <Button
            type="submit"
            variant="primary"
            loading={chat.isPending}
            disabled={!canSend}
            testId="resident-ceo-send"
          >
            {chat.isPending
              ? t("residentCeo.sending")
              : busy
                ? t("residentCeo.wakeStatus.running")
                : t("residentCeo.send")}
          </Button>
        </div>
      </form>

      <ResidentCeoConfigDrawer
        open={settingsOpen}
        repoId={repoId}
        profile={profile}
        instances={instances}
        agentIds={agentIds}
        decisionProviders={decisionProviders}
        saving={configure.isPending}
        savedNotice={configSavedNotice}
        error={configure.error}
        onClose={() => setSettingsOpen(false)}
        onSave={(input) => configure.mutate(input)}
      />
    </section>
  );
}
