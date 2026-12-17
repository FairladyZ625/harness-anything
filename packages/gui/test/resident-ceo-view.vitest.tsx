// harness-test-tier: contract
// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  isResidentCeoConversationCause,
  residentCeoHistoryCauseFilters,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { assertRendererRpc } from "../src/preload/allowlist.ts";
import { setActiveLocale } from "../src/renderer/i18n/core.ts";
import {
  isResidentCeoHistoryEntry,
  isResidentCeoProfile,
  readResidentCeoHistoryReceipt,
  readResidentCeoProposalDecisionReceipt,
  readResidentCeoProposalsReceipt,
  readResidentCeoStatusReceipt,
  type ResidentCeoDelegationProposalRead,
  type ResidentCeoHistoryEntryRead,
  type ResidentCeoProfileRead,
} from "../src/renderer/api-client-resident-ceo.ts";
import { matchesResidentCeoTimelineFilter } from "../src/renderer/views/resident-ceo/ResidentCeoTimeline.tsx";

const api = vi.hoisted(() => ({
  getResidentCeo: vi.fn(),
  configureResidentCeo: vi.fn(),
  startResidentCeo: vi.fn(),
  stopResidentCeo: vi.fn(),
  chatResidentCeo: vi.fn(),
  cancelResidentCeoDelegation: vi.fn(),
  session: vi.fn(),
  tailObservability: vi.fn(),
  getResidentCeoHistory: vi.fn(),
  listResidentCeoProposals: vi.fn(),
  approveResidentCeoProposal: vi.fn(),
  rejectResidentCeoProposal: vi.fn(),
  listInstances: vi.fn(),
  listAgents: vi.fn(),
  listDecisionProviders: vi.fn(),
}));

vi.mock("../src/renderer/api-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/renderer/api-client.ts")>()),
  harnessClient: api,
}));
vi.mock("../src/renderer/agent-runtime-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/renderer/agent-runtime-client.ts")>()),
  agentRuntimeClient: { session: api.session },
}));
vi.mock("../src/renderer/runtime-instance-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/renderer/runtime-instance-client.ts")>()),
  runtimeInstanceClient: { list: api.listInstances },
}));
vi.mock("../src/renderer/agent-entity-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/renderer/agent-entity-client.ts")>()),
  agentEntityClient: { listAgents: api.listAgents },
}));
vi.mock("../src/renderer/decision-provider-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/renderer/decision-provider-client.ts")>()),
  decisionProviderClient: { list: api.listDecisionProviders },
}));

import { ResidentCeoView } from "../src/renderer/views/ResidentCeoView.tsx";

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  setActiveLocale("en-US");
});

const mounted: Root[] = [];
afterEach(async () => {
  await act(async () => {
    for (const root of mounted.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  vi.clearAllMocks();
});

const phase3Profile: ResidentCeoProfileRead = {
  schema: "resident-ceo-profile/v1",
  principalPersonId: "person_owner",
  repoId: "repo-one",
  runtimeInstanceId: "instance-one",
  model: "model-one",
  heartbeatIntervalSec: 300,
  executionPolicy: "approval-gated",
  defaultWorkId: "task_work_1",
  defaultAgentId: "neon",
  autoApproveSenders: ["person_trusted"],
  approvalGate: {
    mode: "auto-promote",
    providerId: "decider-1",
    minConfidence: 0.85,
  },
  persistentSessionId: "provider-session-one",
  status: "running",
  lastWake: {
    wakeId: "wake-chat-1",
    cause: "human-chat",
    requestedAt: "2026-11-27T01:00:00.000Z",
    completedAt: "2026-11-27T01:00:03.000Z",
    status: "succeeded",
    runtimeSessionId: "session-chat-1",
    detail: null,
  },
  updatedAt: "2026-11-27T01:00:03.000Z",
};

const sampleHistory: readonly ResidentCeoHistoryEntryRead[] = [
  {
    wakeId: "wake-hb-1",
    cause: "heartbeat",
    requestedAt: "2026-11-27T00:50:00.000Z",
    completedAt: "2026-11-27T00:50:00.000Z",
    status: "succeeded",
    runtimeSessionId: null,
    requestText: null,
    responseText: null,
    detail: "Inbox checked: no open peer requests.",
    execution: { model: "model-one", runtimeInstanceId: "instance-one", permissionMode: "read-only", toolCallCount: 0 },
  },
  {
    wakeId: "wake-peer-1",
    cause: "peer-request",
    requestedAt: "2026-11-27T00:55:00.000Z",
    completedAt: "2026-11-27T00:55:04.000Z",
    status: "succeeded",
    runtimeSessionId: "session-peer-1",
    peerRequestId: "peer_req_42",
    fromPersonId: "person_alice",
    peerSummary: "Investigate edge sync lag",
    requestText: "Please create a task to inspect edge sync lag on node-east.",
    responseText: "Prepared a delegation proposal under task_work_1.",
    detail: null,
    proposalId: "prop_100",
    execution: {
      model: "model-one",
      runtimeInstanceId: "instance-one",
      permissionMode: "read-only",
      toolCallCount: 3,
      inputTokens: 1200,
      outputTokens: 320,
      totalTokens: 1520,
    },
  },
  {
    wakeId: "wake-chat-1",
    cause: "human-chat",
    requestedAt: "2026-11-27T01:00:00.000Z",
    completedAt: "2026-11-27T01:00:03.000Z",
    status: "succeeded",
    runtimeSessionId: "session-chat-1",
    requestText: "Summarize current priorities.",
    responseText: "One peer delegation is waiting for approval.",
    detail: null,
    execution: {
      model: "model-one",
      runtimeInstanceId: "instance-one",
      permissionMode: "read-only",
      toolCallCount: 1,
      inputTokens: 800,
      outputTokens: 150,
      totalTokens: 950,
    },
  },
];

const pendingProposal: ResidentCeoDelegationProposalRead = {
  proposalId: "prop_100",
  peerRequestId: "peer_req_42",
  fromPersonId: "person_alice",
  summary: "Investigate edge sync lag on node-east",
  proposedTitle: "Diagnose edge sync lag on node-east",
  proposedWorkId: "task_work_1",
  proposedAgentId: "neon",
  proposedTargetNodeId: "node-east",
  proposedPrompt: "Check replication lag and report root cause.",
  rationale: "Scoped read-only investigation with concrete target node.",
  wakeId: "wake-peer-1",
  status: "pending_approval",
  approvalMode: null,
  createdAt: "2026-11-27T00:55:04.000Z",
  decidedAt: null,
  decidedByPersonId: null,
  promotedTaskId: null,
  dispatchedTargetNodeId: null,
  dispatchRuntimeSessionId: null,
  dispatchError: null,
  rejectionReason: null,
  gateVerdict: {
    mode: "auto-promote",
    selected: "require_human_approval",
    confidence: 0.72,
    minConfidence: 0.85,
    providerId: "decider-1",
    model: "decider-v1",
    evaluatedAt: "2026-11-27T00:55:05.000Z",
    fallbackReason: "confidence_below_threshold",
  },
  terminalOutcome: null,
};

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function mountCockpit(options?: {
  readonly profile?: ResidentCeoProfileRead | null;
  readonly history?: readonly ResidentCeoHistoryEntryRead[];
  readonly proposals?: readonly ResidentCeoDelegationProposalRead[];
}) {
  const activeProfile = options?.profile === undefined ? phase3Profile : options.profile;
  const activeHistory = options?.history ?? sampleHistory;
  const activeProposals = options?.proposals ?? [pendingProposal];
  api.getResidentCeo.mockResolvedValue({ ok: true, profile: activeProfile });
  api.getResidentCeoHistory.mockResolvedValue({ ok: true, profile: activeProfile, history: activeHistory });
  api.listResidentCeoProposals.mockResolvedValue({ ok: true, profile: activeProfile, proposals: activeProposals });
  api.listInstances.mockResolvedValue({
    instances: [
      {
        instanceId: "instance-one",
        providerId: "openai",
        name: "Local provider",
        enabled: true,
        models: ["model-one", "model-two"],
        defaultModel: "model-one",
      },
    ],
  });
  api.listAgents.mockResolvedValue([{ id: "neon", name: "Neon", role: "worker" }]);
  api.listDecisionProviders.mockResolvedValue([
    { providerId: "decider-1", name: "Decider One", enabled: true, model: "decider-v1", providerType: "decisions" },
  ]);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ResidentCeoView, { repoId: "repo-one" }),
      ),
    );
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    if (
      queryClient.isFetching() === 0 &&
      container.querySelector('[data-testid="resident-ceo-status"]')?.textContent !== "Not configured"
    )
      break;
  }
  return { container, queryClient };
}

describe("resident CEO client contract validation (N/N-1)", () => {
  it("accepts Phase 1 minimal profile, Phase 2/3 full profile, and unknown additive daemon fields", () => {
    const phase1Legacy = {
      schema: "resident-ceo-profile/v1",
      principalPersonId: "person_owner",
      runtimeInstanceId: "instance-one",
      model: "model-one",
      heartbeatIntervalSec: 300,
      persistentSessionId: null,
      status: "stopped",
      lastWake: null,
      updatedAt: "2026-11-24T00:00:00.000Z",
    };
    expect(isResidentCeoProfile(phase1Legacy)).toBe(true);
    expect(isResidentCeoProfile({ ...phase3Profile, futureAdditiveField: { ok: true } })).toBe(true);
    expect(isResidentCeoProfile({ ...phase1Legacy, schema: "wrong" })).toBe(false);

    expect(readResidentCeoStatusReceipt({ ok: true, profile: phase3Profile, summary: "running" }).profile?.repoId).toBe(
      "repo-one",
    );
    expect(readResidentCeoStatusReceipt({ ok: true, profile: null, summary: "not configured" }).profile).toBeNull();
    expect(
      readResidentCeoHistoryReceipt({
        ok: true,
        profile: phase3Profile,
        history: sampleHistory,
        nextCursor: "v1:1700000000000:1:wake-1",
        hasMore: true,
      }).hasMore,
    ).toBe(true);
    expect(
      readResidentCeoHistoryReceipt({ ok: true, profile: phase3Profile, history: sampleHistory }).history,
    ).toHaveLength(3);
    expect(
      readResidentCeoProposalsReceipt({ ok: true, profile: phase3Profile, proposals: [pendingProposal] }).proposals,
    ).toHaveLength(1);
    expect(
      readResidentCeoProposalDecisionReceipt({
        ok: true,
        profile: phase3Profile,
        proposal: { ...pendingProposal, status: "promoted", promotedTaskId: "task_promoted_1" },
        promotedTaskId: "task_promoted_1",
      }).promotedTaskId,
    ).toBe("task_promoted_1");
  });

  it("accepts real delegation history entries and profiles with delegations while rejecting unknown causes", () => {
    const delegationEntry = {
      delegationId: "del_5c699c51",
      rootDelegationVersion: 1,
      caller: { id: "lab-runner", kind: "external" },
      wakeId: "wake-del-1",
      cause: "delegation",
      requestedAt: "2026-12-17T00:10:00.000Z",
      completedAt: "2026-12-17T00:10:12.000Z",
      status: "succeeded",
      runtimeSessionId: "session-del-1",
      fromPersonId: "lab-runner",
      requestText: "Run overnight regression check on lab-next.",
      responseText: "Delegated task_reg_1 and verified clean pass.",
      detail: null,
      proposalId: "prop_del_1",
      execution: {
        model: "model-one",
        runtimeInstanceId: "instance-one",
        permissionMode: "read-only",
        toolCallCount: 4,
        inputTokens: 2100,
        cachedInputTokens: 1200,
        cacheHitRate: 0.57,
        outputTokens: 450,
        totalTokens: 2550,
        sessionRotated: false,
        rotationReason: null,
        sessionTurnCount: 1,
      },
    };
    const humanChatEntry = {
      wakeId: "wake-chat-real-1",
      cause: "human-chat",
      requestedAt: "2026-12-17T00:15:00.000Z",
      completedAt: "2026-12-17T00:15:04.000Z",
      status: "succeeded",
      runtimeSessionId: "session-chat-real-1",
      requestText: "你好",
      responseText: "收到，当前运行正常。",
      detail: null,
    };
    const labNextProfile = {
      ...phase3Profile,
      repoId: "lab-next",
      sessionIdleRotateSec: 300,
      sessionMaxInputTokens: 60_000,
      sessionMaxTurns: 20,
      sessionStartedAt: "2026-12-17T00:10:00.000Z",
      sessionTurnCount: 1,
      lastInputTokens: 2100,
      lastCachedInputTokens: 1200,
      lastRotationReason: null,
      lastWake: {
        delegationId: "del_5c699c51",
        rootDelegationVersion: 1,
        caller: { id: "lab-runner", kind: "external" },
        wakeId: "wake-del-1",
        cause: "delegation",
        requestedAt: "2026-12-17T00:10:00.000Z",
        completedAt: "2026-12-17T00:10:12.000Z",
        status: "succeeded",
        runtimeSessionId: "session-del-1",
        detail: null,
      },
      delegations: [
        {
          delegationId: "del_5c699c51",
          rootDelegationVersion: 1,
          version: 2,
          idempotencyKey: "lab-next-nightly-1",
          caller: { id: "lab-runner", kind: "external" },
          status: "completed",
          wake: {
            delegationId: "del_5c699c51",
            rootDelegationVersion: 1,
            caller: { id: "lab-runner", kind: "external" },
            wakeId: "wake-del-1",
            cause: "delegation",
            requestedAt: "2026-12-17T00:10:00.000Z",
            completedAt: "2026-12-17T00:10:12.000Z",
            status: "succeeded",
            runtimeSessionId: "session-del-1",
            detail: null,
          },
          wakeResponse: "Delegated task_reg_1 and verified clean pass.",
          childRuntimeSessionIds: [],
          delivery: {
            delegationId: "del_5c699c51",
            rootDelegationVersion: 1,
            completedAt: "2026-12-17T00:10:12.000Z",
            response: "Delegated task_reg_1 and verified clean pass.",
            runtimeSessionId: "session-del-1",
            proposalIds: ["prop_del_1"],
          },
        },
      ],
    };

    expect(isResidentCeoProfile(labNextProfile)).toBe(true);
    expect(isResidentCeoHistoryEntry(delegationEntry)).toBe(true);
    expect(readResidentCeoStatusReceipt({ ok: true, profile: labNextProfile }).profile?.repoId).toBe("lab-next");

    const parsedHistory = readResidentCeoHistoryReceipt({
      ok: true,
      profile: labNextProfile,
      history: [delegationEntry, humanChatEntry],
      nextCursor: null,
      hasMore: false,
    });
    expect(parsedHistory.history).toHaveLength(2);
    expect(parsedHistory.history[0]?.cause).toBe("delegation");

    // Negative control: unknown wake cause must be rejected cleanly.
    const bogusEntry = { ...delegationEntry, cause: "bogus-cause" };
    expect(isResidentCeoHistoryEntry(bogusEntry)).toBe(false);
    expect(() =>
      readResidentCeoHistoryReceipt({
        ok: true,
        profile: labNextProfile,
        history: [bogusEntry],
      }),
    ).toThrow(/Resident CEO history returned an invalid result/u);
  });

  it("stays synchronized with every non-'all' cause in kernel residentCeoHistoryCauseFilters", () => {
    const causes = residentCeoHistoryCauseFilters.filter(
      (filter): filter is Exclude<(typeof residentCeoHistoryCauseFilters)[number], "all"> => filter !== "all",
    );
    expect(causes.length).toBeGreaterThanOrEqual(4);

    for (const cause of causes) {
      const candidate = {
        wakeId: `wake-ssot-${cause}`,
        cause,
        requestedAt: "2026-12-17T00:00:00.000Z",
        completedAt: "2026-12-17T00:00:01.000Z",
        status: "succeeded",
        runtimeSessionId: null,
        requestText: `req:${cause}`,
        responseText: `res:${cause}`,
        detail: null,
      };
      expect(
        isResidentCeoHistoryEntry(candidate),
        `expected isResidentCeoHistoryEntry({ ..., cause: "${cause}" }) to be true`,
      ).toBe(true);
      expect(matchesResidentCeoTimelineFilter(cause as never, "all")).toBe(true);
      expect(matchesResidentCeoTimelineFilter(cause as never, cause as never)).toBe(true);
      expect(matchesResidentCeoTimelineFilter(cause as never, "conversations")).toBe(
        isResidentCeoConversationCause(cause),
      );
    }
  });
});

describe("resident CEO cockpit view", () => {
  it("renders status top bar, persisted timeline (human-chat/peer-request/collapsed heartbeat), and expandable execution details", async () => {
    const { container } = await mountCockpit();

    expect(container.querySelector('[data-testid="resident-ceo-status"]')?.textContent).toBe("Running");
    expect(container.querySelector('[data-testid="resident-ceo-instance-model"]')?.textContent).toContain(
      "instance-one · model-one",
    );
    expect(container.querySelector('[data-testid="resident-ceo-policy-badge"]')?.textContent).toContain(
      "Allowlist auto-approve",
    );
    expect(container.querySelector('[data-testid="resident-ceo-gate-badge"]')?.textContent).toContain(
      "auto-promote @ 85%",
    );
    expect(container.querySelector('[data-testid="resident-ceo-config-drawer"]')).toBeNull();

    // Default "conversations" tab shows human-chat and peer-request without heartbeat clutter.
    const peerEntry = container.querySelector('[data-testid="resident-ceo-entry-wake-peer-1"]');
    expect(peerEntry?.textContent).toContain("person_alice");
    expect(peerEntry?.textContent).toContain("Investigate edge sync lag");
    expect(peerEntry?.textContent).toContain("Prepared a delegation proposal under task_work_1.");

    const chatEntry = container.querySelector('[data-testid="resident-ceo-entry-wake-chat-1"]');
    expect(chatEntry?.textContent).toContain("Summarize current priorities.");
    expect(chatEntry?.textContent).toContain("One peer delegation is waiting for approval.");
    expect(container.querySelector('[data-testid="resident-ceo-heartbeat-wake-hb-1"]')).toBeNull();

    // Switching to the dedicated Inbox checks tab reveals collapsed-by-default heartbeat logs.
    const hbFilterBtn = container.querySelector('[data-testid="resident-ceo-filter-heartbeat"]') as HTMLButtonElement;
    await act(async () => {
      hbFilterBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(api.getResidentCeoHistory).toHaveBeenCalledWith({
      repoId: "repo-one",
      limit: 40,
      cause: "heartbeat",
    });
    const hbEntry = container.querySelector('[data-testid="resident-ceo-heartbeat-wake-hb-1"]');
    expect(hbEntry?.textContent).toContain("Inbox checked: no open peer requests.");
    expect(container.querySelector('[data-testid="resident-ceo-entry-details-wake-hb-1"]')).toBeNull();

    const hbToggle = container.querySelector(
      '[data-testid="resident-ceo-heartbeat-toggle-wake-hb-1"]',
    ) as HTMLButtonElement;
    await act(async () => {
      hbToggle.click();
    });
    expect(container.querySelector('[data-testid="resident-ceo-entry-details-wake-hb-1"]')?.textContent).toContain(
      "wake-hb-1",
    );

    // Switch back to Conversations tab and expand execution/tool details on peer-request reply
    const convFilterBtn = container.querySelector(
      '[data-testid="resident-ceo-filter-conversations"]',
    ) as HTMLButtonElement;
    await act(async () => {
      convFilterBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(container.querySelector('[data-testid="resident-ceo-entry-details-wake-peer-1"]')).toBeNull();
    const detailsToggle = container.querySelector(
      '[data-testid="resident-ceo-entry-details-toggle-wake-peer-1"]',
    ) as HTMLButtonElement;
    await act(async () => {
      detailsToggle.click();
    });
    const details = container.querySelector('[data-testid="resident-ceo-entry-details-wake-peer-1"]');
    expect(details?.textContent).toContain("session-peer-1");
    expect(details?.textContent).toContain("1520");
    expect(details?.textContent).toContain("3");
  });

  it("loads earlier conversation pages via cursor pagination and shows beginning marker when exhausted", async () => {
    const olderEntry: ResidentCeoHistoryEntryRead = {
      wakeId: "wake-chat-0",
      cause: "human-chat",
      requestedAt: "2026-11-27T00:40:00.000Z",
      completedAt: "2026-11-27T00:40:02.000Z",
      status: "succeeded",
      runtimeSessionId: "session-chat-0",
      requestText: "Earlier conversation turn",
      responseText: "Earlier CEO reply",
      detail: null,
    };
    api.getResidentCeo.mockResolvedValue({ ok: true, profile: phase3Profile });
    api.listResidentCeoProposals.mockResolvedValue({ ok: true, profile: phase3Profile, proposals: [] });
    api.listInstances.mockResolvedValue({ instances: [] });
    api.listAgents.mockResolvedValue([]);
    api.listDecisionProviders.mockResolvedValue([]);
    api.getResidentCeoHistory
      .mockResolvedValueOnce({
        ok: true,
        profile: phase3Profile,
        history: sampleHistory.filter((item) => item.cause !== "heartbeat"),
        nextCursor: "v1:1764204900000:2:wake-peer-1",
        hasMore: true,
      })
      .mockResolvedValueOnce({
        ok: true,
        profile: phase3Profile,
        history: [olderEntry],
        nextCursor: null,
        hasMore: false,
      });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ResidentCeoView, { repoId: "repo-one" }),
        ),
      );
    });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      if (container.querySelector('[data-testid="resident-ceo-load-older"]')) break;
    }

    const loadOlderBtn = container.querySelector('[data-testid="resident-ceo-load-older"]') as HTMLButtonElement;
    expect(loadOlderBtn).not.toBeNull();
    expect(container.querySelector('[data-testid="resident-ceo-entry-wake-chat-0"]')).toBeNull();

    const timeline = container.querySelector<HTMLElement>('[data-testid="resident-ceo-timeline"]')!;
    const first = timeline.querySelector<HTMLElement>("article")!;
    Object.defineProperty(first, "offsetTop", {
      get: () => (timeline.querySelector("[data-testid=resident-ceo-entry-wake-chat-0]") ? 240 : 40),
    });
    await act(async () => {
      loadOlderBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    expect(timeline.scrollTop).toBe(200);
    expect(api.getResidentCeoHistory).toHaveBeenNthCalledWith(2, {
      repoId: "repo-one",
      limit: 40,
      cursor: "v1:1764204900000:2:wake-peer-1",
    });
    const renderedIds = Array.from(container.querySelectorAll('[data-testid^="resident-ceo-entry-wake-"]'))
      .map((el) => el.getAttribute("data-testid"))
      .filter((id) => id && !id.includes("details") && !id.includes("response"));
    expect(renderedIds).toEqual([
      "resident-ceo-entry-wake-chat-0",
      "resident-ceo-entry-wake-peer-1",
      "resident-ceo-entry-wake-chat-1",
    ]);
    expect(container.querySelector('[data-testid="resident-ceo-load-older"]')).toBeNull();
    expect(container.querySelector('[data-testid="resident-ceo-history-start"]')).not.toBeNull();
  });

  it("preserves boundary entries when sending a message slides the latest 40-item window forward after loadOlder, and resets on filter/repo switch", async () => {
    const makeChatEntry = (index: number): ResidentCeoHistoryEntryRead => {
      const id = String(index).padStart(2, "0");
      const iso = new Date(Date.UTC(2026, 10, 27, 0, index, 0)).toISOString();
      return {
        wakeId: `wake-msg-${id}`,
        cause: "human-chat",
        requestedAt: iso,
        completedAt: iso,
        status: "succeeded",
        runtimeSessionId: `session-msg-${id}`,
        requestText: `Question ${id}`,
        responseText: `Answer ${id}`,
        detail: null,
      };
    };

    const allEntries = Array.from({ length: 47 }, (_, i) => makeChatEntry(i + 1));
    const initialHead = allEntries.slice(5, 45); // wake-msg-06 .. wake-msg-45 (40 items)
    const olderPage = allEntries.slice(0, 5); // wake-msg-01 .. wake-msg-05 (5 items)
    const shiftedHead = allEntries.slice(7, 47); // wake-msg-08 .. wake-msg-47 (40 items; 06 & 07 slid off head)

    api.getResidentCeo.mockResolvedValue({ ok: true, profile: phase3Profile });
    api.listResidentCeoProposals.mockResolvedValue({ ok: true, profile: phase3Profile, proposals: [] });
    api.listInstances.mockResolvedValue({ instances: [] });
    api.listAgents.mockResolvedValue([]);
    api.listDecisionProviders.mockResolvedValue([]);
    api.chatResidentCeo.mockResolvedValue({
      ok: true,
      profile: phase3Profile,
      response: "Answer 47",
    });

    let headWindow = initialHead;
    api.getResidentCeoHistory.mockImplementation(
      async (input: { readonly repoId: string; readonly cursor?: string; readonly cause?: string }) => {
        if (input.repoId === "repo-two") {
          return { ok: true, profile: phase3Profile, history: [makeChatEntry(99)], nextCursor: null, hasMore: false };
        }
        if (input.cause === "heartbeat") {
          return { ok: true, profile: phase3Profile, history: [sampleHistory[0]!], nextCursor: null, hasMore: false };
        }
        if (input.cursor === "cursor-before-06") {
          return { ok: true, profile: phase3Profile, history: olderPage, nextCursor: null, hasMore: false };
        }
        return {
          ok: true,
          profile: phase3Profile,
          history: headWindow,
          nextCursor: headWindow === initialHead ? "cursor-before-06" : "cursor-before-08",
          hasMore: true,
        };
      },
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ResidentCeoView, { repoId: "repo-one" }),
        ),
      );
    });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      if (container.querySelector('[data-testid="resident-ceo-load-older"]')) break;
    }

    const loadOlderBtn = container.querySelector('[data-testid="resident-ceo-load-older"]') as HTMLButtonElement;
    await act(async () => {
      loadOlderBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    const getRenderedWakeIds = (): string[] =>
      Array.from(container.querySelectorAll('[data-testid^="resident-ceo-entry-wake-"]'))
        .map((el) => el.getAttribute("data-testid") ?? "")
        .filter((id) => !id.includes("details") && !id.includes("response"))
        .map((id) => id.replace("resident-ceo-entry-", ""));

    expect(getRenderedWakeIds()).toEqual(allEntries.slice(0, 45).map((e) => e.wakeId));
    expect(container.querySelector('[data-testid="resident-ceo-history-start"]')).not.toBeNull();

    // Send a new message while latestHistory advances by 2 items (wake-msg-06 and wake-msg-07 slide off head).
    headWindow = shiftedHead;
    const input = container.querySelector('input[aria-label="Send message"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(input, "Question 47");
    });
    const form = container.querySelector('[data-testid="resident-ceo-composer"]') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Zero dropped boundary entries: all 47 entries remain rendered in chronological order.
    expect(getRenderedWakeIds()).toEqual(allEntries.map((e) => e.wakeId));
    expect(container.querySelector('[data-testid="resident-ceo-entry-wake-msg-06"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="resident-ceo-entry-wake-msg-07"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="resident-ceo-history-start"]')).not.toBeNull();

    // Switching cause filter resets cached older pages cleanly.
    const hbFilterBtn = container.querySelector('[data-testid="resident-ceo-filter-heartbeat"]') as HTMLButtonElement;
    await act(async () => {
      hbFilterBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(container.querySelector('[data-testid="resident-ceo-entry-wake-msg-01"]')).toBeNull();
    expect(container.querySelector('[data-testid="resident-ceo-heartbeat-wake-hb-1"]')).not.toBeNull();

    // Switching repoId resets cleanly as well.
    const convFilterBtn = container.querySelector(
      '[data-testid="resident-ceo-filter-conversations"]',
    ) as HTMLButtonElement;
    await act(async () => {
      convFilterBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ResidentCeoView, { repoId: "repo-two" }),
        ),
      );
    });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      if (container.querySelector('[data-testid="resident-ceo-entry-wake-msg-99"]')) break;
    }
    expect(getRenderedWakeIds()).toEqual(["wake-msg-99"]);
  });

  it("sends a new message and refreshes the persisted timeline", async () => {
    const { container } = await mountCockpit();
    const updatedHistory: readonly ResidentCeoHistoryEntryRead[] = [
      ...sampleHistory,
      {
        wakeId: "wake-chat-2",
        cause: "human-chat",
        requestedAt: "2026-11-27T01:05:00.000Z",
        completedAt: "2026-11-27T01:05:02.000Z",
        status: "succeeded",
        runtimeSessionId: "session-chat-2",
        requestText: "Review the plan",
        responseText: "The current plan is ready.",
        detail: null,
        execution: { model: "model-one", runtimeInstanceId: "instance-one", permissionMode: "read-only" },
      },
    ];
    api.chatResidentCeo.mockResolvedValue({
      ok: true,
      profile: phase3Profile,
      response: "The current plan is ready.",
    });
    api.getResidentCeoHistory.mockResolvedValue({ ok: true, profile: phase3Profile, history: updatedHistory });

    const input = container.querySelector('input[aria-label="Send message"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input, "Review the plan");
    });
    const form = container.querySelector('[data-testid="resident-ceo-composer"]') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    expect(api.chatResidentCeo).toHaveBeenCalledWith({ repoId: "repo-one", message: "Review the plan", detach: true });
    expect(
      container.querySelector('[data-testid="resident-ceo-entry-response-wake-chat-2"]')?.textContent?.trim(),
    ).toBe("The current plan is ready.");
  });

  it("renders Resident CEO replies as formatted Markdown instead of raw markup", async () => {
    const markdownHistory: readonly ResidentCeoHistoryEntryRead[] = [
      {
        wakeId: "wake-md-1",
        cause: "human-chat",
        requestedAt: "2026-11-27T01:10:00.000Z",
        completedAt: "2026-11-27T01:10:02.000Z",
        status: "succeeded",
        runtimeSessionId: "session-md-1",
        requestText: "Give me a status summary.",
        responseText: "### Priority Summary\n\n- **Blocker**: fix `repo.tasks.list` latency\n- Next step: verify build",
        detail: null,
        execution: { model: "model-one", runtimeInstanceId: "instance-one", permissionMode: "read-only" },
      },
    ];
    const { container } = await mountCockpit({ history: markdownHistory });

    const response = container.querySelector('[data-testid="resident-ceo-entry-response-wake-md-1"]');
    expect(response).not.toBeNull();
    expect(response?.querySelector("h3")?.textContent).toBe("Priority Summary");
    expect(response?.querySelector("strong")?.textContent).toBe("Blocker");
    expect(response?.querySelector("code")?.textContent).toBe("repo.tasks.list");
    expect(response?.querySelectorAll("li")).toHaveLength(2);
    expect(response?.textContent).not.toContain("###");
    expect(response?.textContent).not.toContain("**");
  });

  it("renders pending approval proposal card with targetNodeId and Decider Gate verdict, and supports approve and reject", async () => {
    const { container } = await mountCockpit();

    const card = container.querySelector('[data-testid="resident-ceo-proposal-prop_100"]');
    expect(card?.textContent).toContain("person_alice");
    expect(card?.textContent).toContain("Investigate edge sync lag on node-east");
    expect(container.querySelector('[data-testid="resident-ceo-proposal-node-prop_100"]')?.textContent).toContain(
      "node-east",
    );
    expect(container.querySelector('[data-testid="resident-ceo-proposal-gate-prop_100"]')?.textContent).toContain(
      "72% / 85%",
    );

    // One-click approve
    api.approveResidentCeoProposal.mockResolvedValue({
      ok: true,
      profile: phase3Profile,
      proposal: { ...pendingProposal, status: "promoted", promotedTaskId: "task_promoted_99" },
      promotedTaskId: "task_promoted_99",
    });
    const approveBtn = container.querySelector('[data-testid="resident-ceo-approve-prop_100"]') as HTMLButtonElement;
    await act(async () => {
      approveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.approveResidentCeoProposal).toHaveBeenCalledWith({
      repoId: "repo-one",
      proposalId: "prop_100",
      workId: "task_work_1",
    });

    // Reject flow with reason
    api.rejectResidentCeoProposal.mockResolvedValue({
      ok: true,
      profile: phase3Profile,
      proposal: { ...pendingProposal, status: "rejected", rejectionReason: "Deferred to next sprint" },
    });
    const rejectBtn = container.querySelector('[data-testid="resident-ceo-reject-prop_100"]') as HTMLButtonElement;
    await act(async () => {
      rejectBtn.click();
    });
    const reasonInput = container.querySelector(
      '[data-testid="resident-ceo-reject-reason-prop_100"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(reasonInput, "Deferred to next sprint");
    });
    const confirmReject = container.querySelector(
      '[data-testid="resident-ceo-confirm-reject-prop_100"]',
    ) as HTMLButtonElement;
    await act(async () => {
      confirmReject.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.rejectResidentCeoProposal).toHaveBeenCalledWith({
      repoId: "repo-one",
      proposalId: "prop_100",
      reason: "Deferred to next sprint",
    });
  });

  it("shows structured provider errors and supports clearing an ordered fallback list", async () => {
    const profile = {
      ...phase3Profile,
      fallbackRuntimeInstances: [{ runtimeInstanceId: "b" }, { runtimeInstanceId: "c", model: "m" }],
    };
    const { container } = await mountCockpit({
      profile,
      history: [
        {
          ...sampleHistory[2]!,
          status: "failed",
          responseText: null,
          errorCode: "provider_auth_failed",
          detail: "Login required",
        },
      ],
    });
    expect(container.textContent).toContain("provider_auth_failed");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="resident-ceo-open-config"]')!.click();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="resident-ceo-config-fallbacks"]')!;
    const save = container.querySelector<HTMLButtonElement>('[data-testid="resident-ceo-config-save"]')!;
    expect(input.value).toBe("b, c:m");
    await act(async () => {
      setInputValue(input, "b:");
    });
    expect(save.disabled).toBe(true);
    await act(async () => {
      setInputValue(input, "");
    });
    api.configureResidentCeo.mockResolvedValue({ ok: true, profile: phase3Profile });
    await act(async () => {
      save.click();
    });
    expect(api.configureResidentCeo).toHaveBeenCalledWith(expect.objectContaining({ fallbackRuntimeInstances: [] }));
  });

  it("opens the collapsed config drawer and saves Phase 2/3 configuration fields", async () => {
    const { container } = await mountCockpit();
    expect(container.querySelector('[data-testid="resident-ceo-config-drawer"]')).toBeNull();

    const openBtn = container.querySelector('[data-testid="resident-ceo-open-config"]') as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(container.querySelector('[data-testid="resident-ceo-config-drawer"]')).not.toBeNull();

    api.configureResidentCeo.mockResolvedValue({ ok: true, profile: phase3Profile });
    const policySelect = container.querySelector('[data-testid="resident-ceo-config-policy"]') as HTMLSelectElement;
    const gateModeSelect = container.querySelector(
      '[data-testid="resident-ceo-config-gate-mode"]',
    ) as HTMLSelectElement;
    const confidenceInput = container.querySelector(
      '[data-testid="resident-ceo-config-gate-confidence"]',
    ) as HTMLInputElement;
    const allowlistInput = container.querySelector('[data-testid="resident-ceo-config-allowlist"]') as HTMLInputElement;

    await act(async () => {
      setInputValue(policySelect, "approval-gated");
      setInputValue(gateModeSelect, "secondary-guard");
      setInputValue(confidenceInput, "0.9");
      setInputValue(allowlistInput, "person_alice, person_bob");
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-testid="resident-ceo-config-fallbacks"]')!,
        "alt, other:m:2",
      );
    });

    const saveBtn = container.querySelector('[data-testid="resident-ceo-config-save"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(api.configureResidentCeo).toHaveBeenCalledWith({
      repoId: "repo-one",
      runtimeInstanceId: "instance-one",
      model: "model-one",
      heartbeatIntervalSec: 300,
      executionPolicy: "approval-gated",
      defaultWorkId: "task_work_1",
      defaultAgentId: "neon",
      autoApproveSenders: ["person_alice", "person_bob"],
      fallbackRuntimeInstances: [{ runtimeInstanceId: "alt" }, { runtimeInstanceId: "other", model: "m:2" }],
      gateMode: "secondary-guard",
      gateProviderId: "decider-1",
      gateMinConfidence: 0.9,
    });
  });

  it("clarifies 0s event-only / 30–86400s zero-token inbox checks and CEO-only instance/model scope in en-US and zh-CN", async () => {
    const { container } = await mountCockpit();

    const heartbeatMeta = container.querySelector('[data-testid="resident-ceo-heartbeat-meta"]');
    expect(heartbeatMeta?.textContent).toContain("Inbox check 300s (0 tokens idle)");
    expect(heartbeatMeta?.getAttribute("title")).toContain("Set to 0 to disable scheduled polling");
    expect(heartbeatMeta?.getAttribute("title")).toContain("programmatic checks");
    expect(heartbeatMeta?.getAttribute("title")).toContain("zero token usage");
    expect(heartbeatMeta?.getAttribute("title")).toContain("30–86400");

    const instanceModel = container.querySelector('[data-testid="resident-ceo-instance-model"]');
    expect(instanceModel?.getAttribute("title")).toContain("Used only for Resident CEO's own wakes");
    expect(instanceModel?.getAttribute("title")).toContain("Does not override Worker Agents' declared");

    const heartbeatFilter = container.querySelector('[data-testid="resident-ceo-filter-heartbeat"]');
    expect(heartbeatFilter?.textContent).toContain("Inbox checks");
    expect(heartbeatFilter?.getAttribute("data-tip")).toContain("zero token usage");

    const openBtn = container.querySelector('[data-testid="resident-ceo-open-config"]') as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    const modelScopeHint = container.querySelector('[data-testid="resident-ceo-config-model-scope-hint"]');
    expect(modelScopeHint?.textContent).toContain("Used only for Resident CEO's own wakes");
    expect(modelScopeHint?.textContent).toContain("Does not override Worker Agents' declared");

    const heartbeatHint = container.querySelector('[data-testid="resident-ceo-config-heartbeat-hint"]');
    expect(heartbeatHint?.textContent).toContain("Set to 0 to disable scheduled polling");
    expect(heartbeatHint?.textContent).toContain("programmatic checks");
    expect(heartbeatHint?.textContent).toContain("no model call");
    expect(heartbeatHint?.textContent).toContain("zero token usage");
    expect(heartbeatHint?.textContent).toContain("30–86400");

    try {
      setActiveLocale("zh-CN");
      const { container: zhContainer } = await mountCockpit({
        profile: { ...phase3Profile, heartbeatIntervalSec: 0 },
      });

      const zhHeartbeatMeta = zhContainer.querySelector('[data-testid="resident-ceo-heartbeat-meta"]');
      expect(zhHeartbeatMeta?.textContent).toContain("仅事件触发（定时巡检已关闭）");
      expect(zhHeartbeatMeta?.getAttribute("title")).toContain("设为 0 关闭定时巡检");
      expect(zhHeartbeatMeta?.getAttribute("title")).toContain("纯程序巡检");
      expect(zhHeartbeatMeta?.getAttribute("title")).toContain("零 token 消耗");
      expect(zhHeartbeatMeta?.getAttribute("title")).toContain("30–86400 秒");

      const zhFilter = zhContainer.querySelector('[data-testid="resident-ceo-filter-heartbeat"]');
      expect(zhFilter?.textContent).toContain("信箱巡检");

      const zhOpenBtn = zhContainer.querySelector('[data-testid="resident-ceo-open-config"]') as HTMLButtonElement;
      await act(async () => {
        zhOpenBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 15));
      });

      const zhModelScopeHint = zhContainer.querySelector('[data-testid="resident-ceo-config-model-scope-hint"]');
      expect(zhModelScopeHint?.textContent).toContain("仅用于常驻 CEO 自身唤醒");
      expect(zhModelScopeHint?.textContent).toContain("不覆盖 Worker Agent 自身声明");

      const zhHeartbeatHint = zhContainer.querySelector('[data-testid="resident-ceo-config-heartbeat-hint"]');
      expect(zhHeartbeatHint?.textContent).toContain("设为 0 关闭定时巡检");
      expect(zhHeartbeatHint?.textContent).toContain("纯程序巡检");
      expect(zhHeartbeatHint?.textContent).toContain("无新消息时不调模型、零 token 消耗");
      expect(zhHeartbeatHint?.textContent).toContain("30–86400 秒");
    } finally {
      setActiveLocale("en-US");
    }
  });

  it("allows saving heartbeatIntervalSec = 0 in config drawer while keeping 1–29, negatives, >86400, and blank disabled", async () => {
    const { container } = await mountCockpit({
      profile: { ...phase3Profile, heartbeatIntervalSec: 0 },
    });

    expect(container.querySelector('[data-testid="resident-ceo-heartbeat-meta"]')?.textContent).toContain(
      "Event-driven only (polling off)",
    );

    const openBtn = container.querySelector('[data-testid="resident-ceo-open-config"]') as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    const heartbeatInput = container.querySelector('[data-testid="resident-ceo-config-heartbeat"]') as HTMLInputElement;
    const saveBtn = container.querySelector('[data-testid="resident-ceo-config-save"]') as HTMLButtonElement;
    expect(heartbeatInput.value).toBe("0");
    expect(saveBtn.disabled).toBe(false);

    // Negative controls: 1, 29, -1, 86401, empty string all keep Save disabled.
    for (const invalid of ["1", "29", "-1", "86401", ""]) {
      await act(async () => {
        setInputValue(heartbeatInput, invalid);
      });
      expect(saveBtn.disabled, `expected heartbeatIntervalSec="${invalid}" to disable Save`).toBe(true);
    }

    // Positive control: 30 re-enables Save.
    await act(async () => {
      setInputValue(heartbeatInput, "30");
    });
    expect(saveBtn.disabled).toBe(false);

    // Positive control: 0 enables Save and submits heartbeatIntervalSec: 0.
    await act(async () => {
      setInputValue(heartbeatInput, "0");
    });
    expect(saveBtn.disabled).toBe(false);

    api.configureResidentCeo.mockResolvedValue({
      ok: true,
      profile: { ...phase3Profile, heartbeatIntervalSec: 0 },
    });
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.configureResidentCeo).toHaveBeenCalledWith(
      expect.objectContaining({
        repoId: "repo-one",
        heartbeatIntervalSec: 0,
      }),
    );
  });

  it("renders trustedSenders badge/config validation, ha_command proposal one-click approve without workId, and actionAudit log", async () => {
    const trustedProfile: ResidentCeoProfileRead = {
      ...phase3Profile,
      defaultWorkId: null,
      trustedSenders: [
        { personId: "person_chenyirun", trust: "ha-operational" },
        { personId: "person_zeyu", trust: "ha-full-trusted" },
      ],
      actionAuditLog: [
        {
          auditId: "aud_ha_1",
          wakeId: "wake-peer-1",
          channel: "peer-request",
          tier: "ha_command",
          actionKind: "ha_command",
          commandKind: "runtime-cancel",
          riskTier: "operational",
          senderTrust: "ha-operational",
          triggerPeerRequestId: "peer_req_42",
          outcome: "executed",
          approvalMode: "allowlist-auto",
          actorPersonId: "person_chenyirun",
          targetRef: "session/rs_1",
          resultRef: "session/rs_1",
          proposalId: null,
          errorCode: null,
          detail: "runtime-cancel on session/rs_1: ok",
          recordedAt: "2026-12-01T12:00:00.000Z",
        },
      ],
    };
    const haCommandProposal: ResidentCeoDelegationProposalRead = {
      ...pendingProposal,
      proposalId: "prop_ha_200",
      actionKind: "ha_command",
      proposedTitle: "task-delete task/task_old",
      proposedWorkId: null,
      proposedAgentId: null,
      proposedTargetNodeId: null,
      haCommand: {
        command: "task-delete",
        args: { taskId: "task_old", reason: "Obsolete" },
        riskTier: "high_impact_governance",
        senderTrust: "ha-operational",
        targetRef: "task/task_old",
        triggerPeerRequestId: "peer_req_42",
      },
    };
    expect(isResidentCeoProfile(trustedProfile)).toBe(true);

    const { container } = await mountCockpit({
      profile: trustedProfile,
      proposals: [haCommandProposal],
    });

    // Status bar shows HA trust badge.
    expect(container.querySelector('[data-testid="resident-ceo-trust-badge"]')?.textContent).toContain(
      "HA trust: 2 (1 full)",
    );

    // HA command proposal renders command, trust, args, and enables Approve WITHOUT requiring workId.
    expect(container.querySelector('[data-testid="resident-ceo-proposal-command-prop_ha_200"]')?.textContent).toContain(
      "task-delete",
    );
    expect(container.querySelector('[data-testid="resident-ceo-proposal-trust-prop_ha_200"]')?.textContent).toContain(
      "ha-operational",
    );
    expect(container.querySelector('[data-testid="resident-ceo-proposal-args-prop_ha_200"]')?.textContent).toContain(
      "task_old",
    );
    expect(container.querySelector('[data-testid="resident-ceo-proposal-work-input-prop_ha_200"]')).toBeNull();

    api.approveResidentCeoProposal.mockResolvedValue({
      ok: true,
      profile: trustedProfile,
      proposal: { ...haCommandProposal, status: "promoted" },
    });
    const approveBtn = container.querySelector('[data-testid="resident-ceo-approve-prop_ha_200"]') as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(false);
    await act(async () => {
      approveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.approveResidentCeoProposal).toHaveBeenCalledWith({
      repoId: "repo-one",
      proposalId: "prop_ha_200",
    });

    // Action audit log expands and displays brokered command audit entry.
    const auditToggle = container.querySelector('[data-testid="resident-ceo-audit-toggle"]') as HTMLButtonElement;
    await act(async () => {
      auditToggle.click();
    });
    const auditRow = container.querySelector('[data-testid="resident-ceo-audit-row-aud_ha_1"]');
    expect(auditRow?.textContent).toContain("runtime-cancel");
    expect(auditRow?.textContent).toContain("person_chenyirun");
    expect(auditRow?.textContent).toContain("ha-operational");

    // Config drawer validates trustedSenders format and submits valid rows.
    const openBtn = container.querySelector('[data-testid="resident-ceo-open-config"]') as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const trustInput = container.querySelector(
      '[data-testid="resident-ceo-config-trusted-senders"]',
    ) as HTMLInputElement;
    const saveBtn = container.querySelector('[data-testid="resident-ceo-config-save"]') as HTMLButtonElement;
    expect(trustInput.value).toBe("person_chenyirun=ha-operational, person_zeyu=ha-full-trusted");

    await act(async () => {
      setInputValue(trustInput, "person_bad=root");
    });
    expect(saveBtn.disabled).toBe(true);

    await act(async () => {
      setInputValue(trustInput, "person_chenyirun=ha-full-trusted");
    });
    expect(saveBtn.disabled).toBe(false);
    api.configureResidentCeo.mockResolvedValue({ ok: true, profile: trustedProfile });
    await act(async () => {
      saveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.configureResidentCeo).toHaveBeenCalledWith(
      expect.objectContaining({
        trustedSenders: ["person_chenyirun=ha-full-trusted"],
      }),
    );
  });

  it("renders delegation entries cleanly under conversations, delegation, and all filters in en-US and zh-CN without invalid-result banner", async () => {
    const delegationEntry = {
      delegationId: "del_5c699c51",
      rootDelegationVersion: 1,
      caller: { id: "lab-runner", kind: "external" as const },
      wakeId: "wake-del-ui-1",
      cause: "delegation" as ResidentCeoHistoryEntryRead["cause"],
      requestedAt: "2026-12-17T00:20:00.000Z",
      completedAt: "2026-12-17T00:20:08.000Z",
      status: "succeeded" as const,
      runtimeSessionId: "session-del-ui-1",
      fromPersonId: "lab-runner",
      requestText: "Check lab-next queue health",
      responseText: "Queue healthy; 0 blocked tasks.",
      detail: null,
      proposalId: "prop_del_ui_1",
    };
    const chatEntry: ResidentCeoHistoryEntryRead = {
      wakeId: "wake-chat-ui-1",
      cause: "human-chat",
      requestedAt: "2026-12-17T00:25:00.000Z",
      completedAt: "2026-12-17T00:25:02.000Z",
      status: "succeeded",
      runtimeSessionId: "session-chat-ui-1",
      requestText: "你好",
      responseText: "收到。",
      detail: null,
    };
    const hbEntry = sampleHistory[0]!;
    const delegationProfile: ResidentCeoProfileRead = {
      ...phase3Profile,
      lastWake: {
        wakeId: "wake-del-ui-1",
        cause: "delegation" as ResidentCeoHistoryEntryRead["cause"],
        requestedAt: "2026-12-17T00:20:00.000Z",
        completedAt: "2026-12-17T00:20:08.000Z",
        status: "succeeded",
        runtimeSessionId: "session-del-ui-1",
        detail: null,
      },
    };

    const { container, queryClient } = await mountCockpit({
      profile: delegationProfile,
      history: [hbEntry, delegationEntry, chatEntry],
      proposals: [],
    });

    // No invalid-result error banner.
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Resident CEO history returned an invalid result.");

    // Default "conversations" filter shows delegation + human-chat, hiding heartbeat.
    const delCard = container.querySelector('[data-testid="resident-ceo-entry-wake-del-ui-1"]');
    expect(delCard).not.toBeNull();
    expect(delCard?.textContent).toContain("Delegation");
    expect(delCard?.textContent).toContain("lab-runner");
    expect(delCard?.textContent).toContain("del_5c699c51");
    expect(delCard?.textContent).toContain("Check lab-next queue health");
    expect(delCard?.textContent).toContain("Queue healthy; 0 blocked tasks.");
    expect(container.querySelector('[data-testid="resident-ceo-entry-wake-chat-ui-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="resident-ceo-heartbeat-wake-hb-1"]')).toBeNull();

    // Dedicated "delegation" filter pill queries cause: "delegation" and displays only delegation entries.
    const delFilterBtn = container.querySelector('[data-testid="resident-ceo-filter-delegation"]') as HTMLButtonElement;
    expect(delFilterBtn).not.toBeNull();
    expect(delFilterBtn.textContent).toContain("Delegation");
    await act(async () => {
      delFilterBtn.click();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(api.getResidentCeoHistory).toHaveBeenCalledWith({
          repoId: "repo-one",
          limit: 40,
          cause: "delegation",
        });
        const queryState = queryClient.getQueryState(["resident-ceo-history", "repo-one", "delegation"]);
        expect(queryState?.status).toBe("success");
        expect(queryState?.fetchStatus).toBe("idle");
        expect(container.querySelector('[data-testid="resident-ceo-entry-wake-del-ui-1"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="resident-ceo-entry-wake-chat-ui-1"]')).toBeNull();
      });
    });

    // "all" filter renders delegation, human-chat, and heartbeat.
    const allFilterBtn = container.querySelector('[data-testid="resident-ceo-filter-all"]') as HTMLButtonElement;
    await act(async () => {
      allFilterBtn.click();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(api.getResidentCeoHistory).toHaveBeenCalledWith({
          repoId: "repo-one",
          limit: 40,
          cause: "all",
        });
        const queryState = queryClient.getQueryState(["resident-ceo-history", "repo-one", "all"]);
        expect(queryState?.status).toBe("success");
        expect(queryState?.fetchStatus).toBe("idle");
        expect(container.querySelector('[data-testid="resident-ceo-entry-wake-del-ui-1"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="resident-ceo-entry-wake-chat-ui-1"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="resident-ceo-heartbeat-wake-hb-1"]')).not.toBeNull();
      });
    });

    // Verify zh-CN localized filter & badge labels.
    try {
      setActiveLocale("zh-CN");
      const { container: zhContainer } = await mountCockpit({
        profile: delegationProfile,
        history: [delegationEntry, chatEntry],
        proposals: [],
      });
      expect(zhContainer.querySelector('[data-testid="resident-ceo-filter-conversations"]')?.textContent).toContain(
        "对话与委派",
      );
      expect(zhContainer.querySelector('[data-testid="resident-ceo-filter-delegation"]')?.textContent).toContain(
        "外部委派",
      );
      expect(zhContainer.querySelector('[data-testid="resident-ceo-entry-wake-del-ui-1"]')?.textContent).toContain(
        "外部委派",
      );
    } finally {
      setActiveLocale("en-US");
    }
  });
});

describe("live Resident CEO conversation", () => {
  const live = {
    ...sampleHistory[2]!,
    delegationId: "del_live",
    status: "running" as const,
    completedAt: null,
    responseText: null,
  };

  it("passes detached chat and targeted stop through the real Electron allowlist", async () => {
    const { harnessClient } = await vi.importActual<typeof import("../src/renderer/api-client.ts")>(
      "../src/renderer/api-client.ts",
    );
    const request = vi.fn(async (method: string, params: unknown) => {
      assertRendererRpc(method, params);
      return { ok: true, profile: phase3Profile, response: null };
    });
    vi.stubGlobal("harness", { request });
    try {
      await harnessClient.chatResidentCeo({ repoId: "repo-one", message: "go", detach: true });
      await harnessClient.cancelResidentCeoDelegation({ repoId: "repo-one", delegationId: "del_live" });
      const repo = { repoId: "repo-one" };
      expect(request.mock.calls).toEqual([
        ["repo.residentCeo.chat", { repo, payload: { message: "go", detach: true } }],
        ["repo.residentCeo.stop", { repo, payload: { delegationId: "del_live" } }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["", "new draft"])(
    "clears on submit and restores only an untouched draft on rejection (%s)",
    async (next) => {
      const request = Promise.withResolvers<never>();
      api.chatResidentCeo.mockReturnValueOnce(request.promise);
      const { container } = await mountCockpit();
      const input = container.querySelector<HTMLInputElement>('input[aria-label="Send message"]')!;
      const send = container.querySelector<HTMLButtonElement>('[data-testid="resident-ceo-send"]')!;
      await act(async () => setInputValue(input, " original "));
      await act(async () => send.click());
      expect(input.value).toBe("");
      expect(container.querySelector("[data-testid=resident-ceo-timeline]")?.textContent).toContain("original");
      expect(input.disabled).toBe(false);
      expect(api.chatResidentCeo).toHaveBeenCalledWith({ repoId: "repo-one", message: "original", detach: true });
      if (next) await act(async () => setInputValue(input, next));
      await act(async () => request.reject(new Error("launch refused")));
      await vi.waitFor(() => expect(input.value).toBe(next || " original "));
      await vi.waitFor(() => expect(container.textContent).toContain("launch refused"));
    },
  );

  it("uses dispatch history and follow, renders Markdown deltas and refreshes on exit", async () => {
    const cursor = { kind: "dispatch", offset: 20 };
    const event = (payload: object) => ({ kind: "provider_event", event: { type: "model.streaming", payload } });
    api.session.mockResolvedValue({ session: { lifecycle: { dispatchId: "dispatch_live" } } });
    const end = Promise.withResolvers<unknown>();
    api.tailObservability
      .mockResolvedValueOnce({
        items: [
          event({ kind: "reasoning_delta", delta: "checking scope" }),
          event({ kind: "tool_call", toolName: "inspect", toolCallId: "tc1", input: {} }),
          event({ kind: "text_delta", delta: "**partial" }),
        ],
        done: true,
        liveCursor: cursor,
      })
      .mockReturnValueOnce(end.promise);
    const { container } = await mountCockpit({ history: [live] });
    const dispatch = { repoId: "repo-one", kind: "dispatch", dispatchId: "dispatch_live" };
    await vi.waitFor(() =>
      expect(container.querySelector("[data-testid=session-transcript-text] strong")?.textContent).toBe("partial"),
    );
    expect(api.session).toHaveBeenCalledWith("repo-one", "session-chat-1");
    expect(api.tailObservability).toHaveBeenCalledWith({ ...dispatch, direction: "history" });
    expect(container.querySelector("[data-testid=session-transcript-thinking]")?.textContent).toContain(
      "checking scope",
    );
    expect(container.querySelector("[data-testid=session-transcript-tool_call]")?.textContent).toContain("inspect");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Send message"]')!;
    await act(async () => setInputValue(input, "next"));
    expect(container.querySelector<HTMLButtonElement>('[data-testid="resident-ceo-send"]')?.disabled).toBe(true);
    await vi.waitFor(
      () => expect(api.tailObservability).toHaveBeenCalledWith({ ...dispatch, direction: "follow", cursor }),
      { timeout: 1800 },
    );
    api.getResidentCeoHistory.mockResolvedValue({ ok: true, history: sampleHistory });
    api.getResidentCeoHistory.mockClear();
    api.getResidentCeo.mockClear();
    await act(async () => end.resolve({ items: [{ kind: "process_exit" }], done: true }));
    expect(api.getResidentCeoHistory).toHaveBeenCalledOnce();
    expect(api.getResidentCeo).toHaveBeenCalledOnce();
    expect(input.value).toBe("next");
  });

  it("offers targeted cancellation and collapses large delegation prompts in both locales", async () => {
    api.cancelResidentCeoDelegation.mockResolvedValue({ ok: true, profile: phase3Profile });
    for (const [locale, label, show, hide, prompt] of [
      ["en-US", "Cancel turn", "Show prompt", "Hide prompt", "x".repeat(401)],
      ["zh-CN", "取消本轮", "展开请求", "收起请求", "one\ntwo\nthree\nfour\nfive\nsix\nseven"],
    ] as const) {
      setActiveLocale(locale);
      try {
        const { container } = await mountCockpit({
          history: [{ ...live, cause: "delegation", runtimeSessionId: null, requestText: prompt }],
        });
        const button = (text: string) =>
          Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text)!;
        expect(container.textContent).not.toContain(prompt);
        await act(async () => button(show).click());
        expect(container.textContent).toContain(prompt);
        await act(async () => button(hide).click());
        expect(container.textContent).not.toContain(prompt);
        await act(async () => button(label).click());
        expect(api.cancelResidentCeoDelegation).toHaveBeenCalledWith({ repoId: "repo-one", delegationId: "del_live" });
      } finally {
        setActiveLocale("en-US");
      }
    }
  });

  it("leaves the bottom on upward scroll and returns on demand", async () => {
    const { container } = await mountCockpit();
    const viewport = container.querySelector<HTMLElement>("[data-testid=resident-ceo-timeline]")!;
    Object.defineProperties(viewport, { scrollHeight: { value: 1200 }, clientHeight: { value: 300 } });
    let position = 0;
    Object.defineProperty(viewport, "scrollTop", {
      get: () => position,
      set: (top: number) => {
        position = Math.round(top);
      },
    });
    viewport.style.overflow = "auto";
    await act(async () => {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    });
    const jump = container.querySelector<HTMLButtonElement>("[data-testid=resident-ceo-scroll-bottom]");
    expect(jump?.textContent).toContain("Scroll to bottom");
    await act(async () => jump!.click());
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThanOrEqual(899), { timeout: 3000 });
    expect(container.querySelector("[data-testid=resident-ceo-scroll-bottom]")).toBeNull();
  });
});
