// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  dispatchLifecycleView,
  reduceDispatchLifecycle,
  type AgentRuntimeEventV1,
  type DispatchLifecycleGroup,
  type DispatchLifecycleView,
  type TaskEventV1,
  type TaskProjection,
} from "@harness-anything/kernel";
import {
  cursorSecretBytesOrNull,
  finalizeFleetTokenUsageDetailResult,
  fleetTokenUsageDetailCursorKey,
  isValidTokenUsageDetailCursor,
  readTokenUsageDetailPage,
  unwrapFleetTokenUsageDetailCursor,
  wrapFleetTokenUsageDetailCursor,
  type TokenUsageDetailProjection,
  type TokenUsagePricingContext,
} from "@harness-anything/application/queries";

const DEFINITION_SNAPSHOT = {
  schema: "agent-definition-snapshot/v1" as const,
  configVersion: 1,
  instanceId: "inst-app",
  installationId: "install-app",
  kindId: "claude-code",
  providerId: "anthropic",
  model: "claude-haiku-4-5",
  reasoningEffort: null,
  endpointKind: "official" as const,
  baseUrlHash: null,
  authMode: "subscription" as const,
};

function makePricing(version: string, fingerprint: string, ratePerMillion = 1.0): TokenUsagePricingContext {
  return {
    version,
    fingerprint,
    costOf: (_model, metrics) =>
      metrics === null
        ? { costUsd: 0, unpricedTokens: 0 }
        : { costUsd: (metrics.totalTokens * ratePerMillion) / 1_000_000, unpricedTokens: 0 },
  };
}

function makeDispatchEvent(
  rev: number,
  dispatchId: string,
  runtimeSessionId: string,
  startedAt: string,
  task?: { readonly taskId: string; readonly executionId: string },
): Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }> {
  return {
    schema: "agent-runtime-event/v1",
    type: "runtime_dispatch_requested",
    eventId: `ev-${dispatchId}`,
    opId: `op-${dispatchId}`,
    workspaceRevision: rev,
    occurredAt: startedAt,
    actor: { principal: { personId: "person-a" }, executor: null },
    source: "local",
    payload: {
      dispatchId,
      runtimeSessionId,
      instanceId: "inst-app",
      kindId: "claude-code",
      agentId: "agent-app",
      agentName: "App Agent",
      startedAt,
      ...(task ? { taskId: task.taskId, executionId: task.executionId } : {}),
      definitionSnapshotRef: "artifact:runtime-definitions/test/v1",
      definitionSnapshot: DEFINITION_SNAPSHOT,
    },
  };
}

function makeStartedEvent(
  rev: number,
  runtimeSessionId: string,
  occurredAt: string,
): Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_started" }> {
  return {
    schema: "agent-runtime-event/v1",
    type: "runtime_session_started",
    eventId: `ev-start-${rev}`,
    opId: `op-start-${rev}`,
    workspaceRevision: rev,
    occurredAt,
    actor: { principal: { personId: "person-a" }, executor: null },
    source: "local",
    payload: {
      runtimeSessionId,
      instanceId: "inst-app",
      kindId: "claude-code",
      launchGeneration: 1,
      pid: 4200,
    },
  };
}

function makeOutcomeEvent(
  rev: number,
  dispatchId: string,
  runtimeSessionId: string,
  outcome: "succeeded" | "stopped",
  occurredAt: string,
): Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_outcome_observed" }> {
  return {
    schema: "agent-runtime-event/v1",
    type: "runtime_session_outcome_observed",
    eventId: `ev-out-${rev}`,
    opId: `op-out-${rev}`,
    workspaceRevision: rev,
    occurredAt,
    actor: { principal: { personId: "person-a" }, executor: null },
    source: "local",
    payload: {
      runtimeSessionId,
      dispatchId,
      outcome,
      endedAt: occurredAt,
      exitCode: 0,
      resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
      result: { sha256: "a".repeat(64), size: 10, mediaType: "text/plain" },
      runtimeMetrics: {
        inputTokens: 1_000,
        cacheReadTokens: 0,
        outputTokens: 200,
        totalTokens: 1_200,
        toolCallCount: 1,
        usageUnavailable: false,
      },
      cacheWriteTokens: 100,
    },
  };
}

function makeSubmissionEvent(rev: number, taskId: string, executionId: string, occurredAt: string): TaskEventV1 {
  return {
    schema: "task-event/v1",
    type: "execution_submitted",
    eventId: `ev-sub-${rev}`,
    opId: `op-sub-${rev}`,
    taskId,
    workspaceRevision: rev,
    occurredAt,
    actor: { principal: { personId: "person-a" }, executor: null },
    source: "local",
    payload: {
      execution: {
        executionId,
        iteration: 1,
        status: "submitted",
        submission: {
          submittedAt: occurredAt,
          summary: "Delivered",
          commitSha: "a".repeat(40),
          deliverables: [],
          outputs: [],
        },
      },
    },
  } as unknown as TaskEventV1;
}

test("F19 + F11 + F13 + F18: pure application query pins pricing version/fingerprint, folds task+dispatch delivery at <= maxRevision, bounds Page-1 session IDs, and derives canonical repoId cursors", () => {
  const nowIso = "2026-11-21T12:00:00.000Z";
  const d1 = makeDispatchEvent(1, "dispatch_00000000000000000000aa01", "sess-1", "2026-11-21T11:00:00.000Z", {
    taskId: "task_1",
    executionId: "exe_1",
  });
  const d1Start = makeStartedEvent(2, "sess-1", "2026-11-21T11:00:01.000Z");
  const d1Sub = makeSubmissionEvent(3, "task_1", "exe_1", "2026-11-21T11:00:02.000Z");
  const d1Out = makeOutcomeEvent(4, d1.payload.dispatchId, "sess-1", "stopped", "2026-11-21T11:00:03.000Z");

  const d2 = makeDispatchEvent(5, "dispatch_00000000000000000000aa02", "sess-2", "2026-11-21T11:10:00.000Z");
  const d2Start = makeStartedEvent(6, "sess-2", "2026-11-21T11:10:01.000Z");
  const d2Out = makeOutcomeEvent(7, d2.payload.dispatchId, "sess-2", "succeeded", "2026-11-21T11:10:02.000Z");

  const rows: ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"] = [
    {
      event: d2,
      metrics: { ...d2Out.payload.runtimeMetrics!, cacheWriteTokens: 100 },
      endedAt: d2Out.payload.endedAt!,
      outcome: "succeeded",
    },
    {
      event: d1,
      metrics: { ...d1Out.payload.runtimeMetrics!, cacheWriteTokens: 100 },
      endedAt: d1Out.payload.endedAt!,
      outcome: "stopped",
    },
  ];

  // Current live view of d1 has advanced past watermark=7 (revision=99) after a later task transition.
  let d1Group: DispatchLifecycleGroup | null = null;
  for (const ev of [d1, d1Start, d1Sub, d1Out]) {
    const step = reduceDispatchLifecycle(d1Group, ev as never);
    if (step.kind === "applied") d1Group = step.group;
  }
  const advancedView: DispatchLifecycleView = {
    ...dispatchLifecycleView(d1Group!, d1.payload.dispatchId),
    revision: 99,
  };

  let d2Group: DispatchLifecycleGroup | null = null;
  for (const ev of [d2, d2Start, d2Out]) {
    const step = reduceDispatchLifecycle(d2Group, ev as never);
    if (step.kind === "applied") d2Group = step.group;
  }
  const d2View = dispatchLifecycleView(d2Group!, d2.payload.dispatchId);

  const sessionQueryCalls: Array<{
    readonly sessionId: string;
    readonly types: readonly string[];
    readonly options?: { readonly maxRevision?: number; readonly limit?: number; readonly order?: "asc" | "desc" };
  }> = [];

  let readDispatchLifecycleCalls = 0;
  const projection: TokenUsageDetailProjection = {
    readRuntimeDispatchPage: (query) => {
      const startIndex = query.cursor ? 1 : 0,
        slice = rows.slice(startIndex, startIndex + query.limit);
      return {
        rows: slice,
        done: startIndex + slice.length >= rows.length,
        nextCursor:
          startIndex + slice.length < rows.length
            ? {
                startedAt: slice.at(-1)!.event.payload.startedAt!,
                dispatchId: slice.at(-1)!.event.payload.dispatchId,
              }
            : null,
      };
    },
    readDispatchLifecycle: (query) => {
      readDispatchLifecycleCalls += 1;
      const ids = query.by === "dispatch" ? query.dispatchIds : [];
      return {
        status: "ready",
        watermark: 99,
        sourceRevision: 99,
        rows: ids.flatMap((id) =>
          id === d1.payload.dispatchId ? [advancedView] : id === d2.payload.dispatchId ? [d2View] : [],
        ),
        nextCursor: null,
      };
    },
    readRuntimeSessionEventsByType: (sessionId, types, options) => {
      sessionQueryCalls.push({ sessionId, types, options });
      if (sessionId !== "sess-1") return [];
      const all = [d1Start, d1Out].filter(
        (ev) =>
          types.includes(ev.type) &&
          (options?.maxRevision === undefined || ev.workspaceRevision <= options.maxRevision),
      );
      const ordered = options?.order === "desc" ? all.toReversed() : all;
      return options?.limit === undefined ? ordered : ordered.slice(0, options.limit);
    },
    readTaskSubmissionOperation: (taskId, executionId) =>
      taskId === "task_1" && executionId === "exe_1" ? d1Sub.opId : null,
    readTaskOperation: (opId) => (opId === d1Sub.opId ? { event: d1Sub, watermark: 99 } : null),
  };

  const testSecret = "app-cluster-cursor-secret-32bytes",
    pricingV1 = makePricing("2026-11-20", "1111111111111111", 1.0);
  const page1 = readTokenUsageDetailPage({
    repoId: "repo-canonical",
    now: nowIso,
    range: "today",
    member: { kind: "agent", agentId: "agent-app" },
    limit: 1,
    cursorSecret: testSecret,
    pricing: pricingV1,
    entityLabel: () => null,
    projection,
    cut: { status: "ready", watermark: 7, sourceRevision: 7 },
  });
  assert.equal(page1.sessions.length, 1);
  assert.equal(page1.sessions[0]!.dispatchId, d2.payload.dispatchId);
  assert.equal(page1.pricing.version, "2026-11-20");
  assert.ok(page1.page?.nextCursor);

  // Page 2 at pinnedWatermark=7: continuation pages MUST NOT call readDispatchLifecycle at all (0 group_json reads, F11),
  // reconstructing directly from bounded canonical events at <= 7 and folding execution_submitted(rev 3) + stopped(rev 4)
  // -> authoritative displayStatus = "succeeded" (NOT raw "stopped")!
  readDispatchLifecycleCalls = 0;
  const page2 = readTokenUsageDetailPage({
    repoId: "repo-canonical",
    now: nowIso,
    range: "today",
    member: { kind: "agent", agentId: "agent-app" },
    limit: 1,
    cursor: page1.page!.nextCursor!,
    cursorSecret: testSecret,
    pricing: pricingV1,
    entityLabel: () => null,
    projection,
    cut: { status: "ready", watermark: 99, sourceRevision: 99 },
  });
  assert.equal(
    readDispatchLifecycleCalls,
    0,
    "F11: cursor continuation must NEVER query current dispatch_lifecycle_attempt/group_json",
  );
  assert.equal(page2.sessions.length, 1);
  assert.equal(page2.sessions[0]!.dispatchId, d1.payload.dispatchId);
  assert.equal(
    page2.sessions[0]!.outcome,
    "succeeded",
    "F13: delivered stopped session at <= maxRevision must stay succeeded even when current view.revision > maxRevision",
  );
  assert.equal(page2.pricing.version, "2026-11-20");
  assert.equal(page2.page?.nextCursor, null);
  assert.ok(sessionQueryCalls.length >= 2);
  assert.ok(
    sessionQueryCalls.some((call) => call.types.includes("runtime_session_cancelled")),
    "F13: coreSessionEvents must include runtime_session_cancelled",
  );
  for (const call of sessionQueryCalls) {
    assert.equal(call.options?.maxRevision, 7, "F11: readRuntimeSessionEventsByType must receive maxRevision");
    assert.equal(call.options?.order, "desc", "F11: readRuntimeSessionEventsByType must scan desc");
    assert.ok(
      typeof call.options?.limit === "number" && call.options.limit > 0 && call.options.limit <= 64,
      "F11: readRuntimeSessionEventsByType must enforce bounded limit",
    );
  }

  // F13 pricing invalidation: new version OR same version with changed rate fingerprint invalidates cursor!
  for (const driftedPricing of [
    makePricing("2026-11-21", "1111111111111111", 1.0),
    makePricing("2026-11-20", "2222222222222222", 2.0),
  ]) {
    assert.throws(
      () =>
        readTokenUsageDetailPage({
          repoId: "repo-canonical",
          now: nowIso,
          range: "today",
          member: { kind: "agent", agentId: "agent-app" },
          limit: 1,
          cursor: page1.page!.nextCursor!,
          cursorSecret: testSecret,
          pricing: driftedPricing,
          entityLabel: () => null,
          projection,
          cut: { status: "ready", watermark: 99, sourceRevision: 99 },
        }),
      (error: unknown) => (error as { code?: string })?.code === "invalid_cursor",
    );
  }

  // F11 Page-1 bounded session ID tracking: exceeding maxWindowSessions fails closed with resource_exhausted!
  assert.throws(
    () =>
      readTokenUsageDetailPage({
        repoId: "repo-canonical",
        now: nowIso,
        range: "today",
        member: { kind: "agent", agentId: "agent-app" },
        limit: 1,
        cursorSecret: testSecret,
        maxWindowSessions: 1,
        pricing: pricingV1,
        entityLabel: () => null,
        projection,
        cut: { status: "ready", watermark: 7, sourceRevision: 7 },
      }),
    (error: unknown) => (error as { code?: string })?.code === "resource_exhausted",
  );

  // F20: missing or empty cursorSecret MUST fail closed with cursor_secret_unconfigured (never empty repoId-only HMAC!).
  assert.equal(cursorSecretBytesOrNull(undefined), null);
  assert.equal(cursorSecretBytesOrNull(""), null);
  assert.equal(cursorSecretBytesOrNull(Buffer.alloc(0)), null);
  assert.ok(cursorSecretBytesOrNull(testSecret) !== null);
  for (const missingSecret of [undefined, "", Buffer.alloc(0)]) {
    assert.throws(
      () =>
        readTokenUsageDetailPage({
          repoId: "repo-canonical",
          now: nowIso,
          range: "today",
          member: { kind: "agent", agentId: "agent-app" },
          limit: 1,
          ...(missingSecret === undefined ? {} : { cursorSecret: missingSecret }),
          pricing: pricingV1,
          entityLabel: () => null,
          projection,
          cut: { status: "ready", watermark: 7, sourceRevision: 7 },
        }),
      (error: unknown) => (error as { code?: string })?.code === "cursor_secret_unconfigured",
    );
  }
  assert.throws(
    () => fleetTokenUsageDetailCursorKey("repo-canonical", ""),
    (error: unknown) => (error as { code?: string })?.code === "cursor_secret_unconfigured",
  );
  assert.throws(
    () => finalizeFleetTokenUsageDetailResult(null, "repo-canonical", null, page1),
    (error: unknown) => (error as { code?: string })?.code === "cursor_secret_unconfigured",
  );

  // F18 + F20: canonical repoId + server cursorSecret rejects cross-repo and mismatched-secret cursors.
  assert.equal(
    isValidTokenUsageDetailCursor(page1.page!.nextCursor!, {
      repoId: "repo-canonical",
      nowMs: Date.parse(nowIso),
      cursorSecret: testSecret,
      pricingVersion: "2026-11-20",
      pricingFingerprint: "1111111111111111",
    }),
    true,
  );
  assert.equal(
    isValidTokenUsageDetailCursor(page1.page!.nextCursor!, {
      repoId: "repo-canonical",
      nowMs: Date.parse(nowIso),
      cursorSecret: "wrong-secret",
    }),
    false,
  );
  assert.equal(
    isValidTokenUsageDetailCursor(page1.page!.nextCursor!, {
      repoId: "other-repo",
      nowMs: Date.parse(nowIso),
      cursorSecret: testSecret,
    }),
    false,
  );
  const keyA = fleetTokenUsageDetailCursorKey("repo-canonical", "cluster-secret-1"),
    keySame = fleetTokenUsageDetailCursorKey("repo-canonical", "cluster-secret-1"),
    keyOther = fleetTokenUsageDetailCursorKey("repo-canonical", "cluster-secret-2"),
    wrapped = finalizeFleetTokenUsageDetailResult(keyA, "repo-canonical", null, page1) as {
      readonly page: { readonly nextCursor: string };
    };
  assert.equal(
    unwrapFleetTokenUsageDetailCursor(keySame, "repo-canonical", wrapped.page.nextCursor),
    page1.page!.nextCursor!,
  );
  assert.equal(unwrapFleetTokenUsageDetailCursor(keyOther, "repo-canonical", wrapped.page.nextCursor), null);
  assert.equal(unwrapFleetTokenUsageDetailCursor(keyA, "other-repo", wrapped.page.nextCursor), null);
});

test("F13 + F11: pre-watermark runtime_session_cancelled + post-watermark exit folds to settling/unknown (never running) with 0 readDispatchLifecycle calls", () => {
  const nowIso = "2026-11-21T12:00:00.000Z",
    testSecret = "cancel-regression-secret-32bytes";
  const d1 = makeDispatchEvent(1, "dispatch_00000000000000000000bb01", "sess-cancelled", "2026-11-21T11:00:00.000Z"),
    d1Start = makeStartedEvent(2, "sess-cancelled", "2026-11-21T11:00:01.000Z"),
    d1Cancel: Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_cancelled" }> = {
      schema: "agent-runtime-event/v1",
      type: "runtime_session_cancelled",
      eventId: "ev-cancel-3",
      opId: "op-cancel-3",
      workspaceRevision: 3,
      occurredAt: "2026-11-21T11:00:02.000Z",
      actor: { principal: { personId: "person-a" }, executor: null },
      source: "local",
      payload: { runtimeSessionId: "sess-cancelled" },
    },
    d2 = makeDispatchEvent(4, "dispatch_00000000000000000000bb02", "sess-newest", "2026-11-21T11:10:00.000Z"),
    d2Start = makeStartedEvent(5, "sess-newest", "2026-11-21T11:10:01.000Z"),
    d1Exit: Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_exited" }> = {
      schema: "agent-runtime-event/v1",
      type: "runtime_session_exited",
      eventId: "ev-exit-10",
      opId: "op-exit-10",
      workspaceRevision: 10,
      occurredAt: "2026-11-21T11:15:00.000Z",
      actor: { principal: { personId: "person-a" }, executor: null },
      source: "local",
      payload: { runtimeSessionId: "sess-cancelled" },
    };

  let d2Group: DispatchLifecycleGroup | null = null;
  for (const ev of [d2, d2Start]) {
    const step = reduceDispatchLifecycle(d2Group, ev as never);
    if (step.kind === "applied") d2Group = step.group;
  }
  const d2View = dispatchLifecycleView(d2Group!, d2.payload.dispatchId);

  const rows: ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"] = [
    { event: d2, metrics: null, endedAt: null, outcome: null },
    { event: d1, metrics: null, endedAt: null, outcome: null },
  ];

  let lifecycleCalls = 0;
  const projection: TokenUsageDetailProjection = {
    readRuntimeDispatchPage: (query) => {
      const startIndex = query.cursor ? 1 : 0,
        slice = rows.slice(startIndex, startIndex + query.limit);
      return {
        rows: slice,
        done: startIndex + slice.length >= rows.length,
        nextCursor:
          startIndex + slice.length < rows.length
            ? {
                startedAt: slice.at(-1)!.event.payload.startedAt!,
                dispatchId: slice.at(-1)!.event.payload.dispatchId,
              }
            : null,
      };
    },
    readDispatchLifecycle: () => {
      lifecycleCalls += 1;
      return { status: "ready", watermark: 5, sourceRevision: 5, rows: [d2View], nextCursor: null };
    },
    readRuntimeSessionEventsByType: (sessionId, types, options) => {
      if (sessionId !== "sess-cancelled") return [];
      const all = [d1Start, d1Cancel, d1Exit].filter(
        (ev) =>
          types.includes(ev.type) &&
          (options?.maxRevision === undefined || ev.workspaceRevision <= options.maxRevision),
      );
      const ordered = options?.order === "desc" ? all.toReversed() : all;
      return options?.limit === undefined ? ordered : ordered.slice(0, options.limit);
    },
  };

  const pricing = makePricing("2026-11-20", "1111111111111111", 1.0);
  const page1 = readTokenUsageDetailPage({
    repoId: "repo-cancel",
    now: nowIso,
    range: "today",
    member: { kind: "agent", agentId: "agent-app" },
    limit: 1,
    cursorSecret: testSecret,
    pricing,
    entityLabel: () => null,
    projection,
    cut: { status: "ready", watermark: 5, sourceRevision: 5 },
  });
  assert.ok(page1.page?.nextCursor);

  lifecycleCalls = 0;
  const page2 = readTokenUsageDetailPage({
    repoId: "repo-cancel",
    now: nowIso,
    range: "today",
    member: { kind: "agent", agentId: "agent-app" },
    limit: 1,
    cursor: page1.page!.nextCursor!,
    cursorSecret: testSecret,
    pricing,
    entityLabel: () => null,
    projection,
    cut: { status: "ready", watermark: 10, sourceRevision: 10 },
  });
  assert.equal(lifecycleCalls, 0, "F11: continuation must not read current dispatch_lifecycle projection");
  assert.equal(page2.sessions.length, 1);
  assert.equal(page2.sessions[0]!.dispatchId, d1.payload.dispatchId);
  assert.equal(
    page2.sessions[0]!.outcome,
    "unknown",
    "F13: pre-watermark runtime_session_cancelled + post-watermark exit must fold to settling/unknown (never running)",
  );
});

test("RFC 2104 HMAC-SHA256 cursor signatures match short and >64B keys and stay invariant when pageSizes.sessions changes", () => {
  const vectors = [
    {
      name: "short-20B",
      key: Buffer.alloc(20, 0x0b),
      repoId: "repo-canonical",
      innerCursor: "v3.inner",
      expectedHex: "0ec4f31127db27a4f3921724956871dc96bb035ce21ac9ecede49ef200ac2976",
    },
    {
      name: "exact-64B-utf8",
      key: Buffer.alloc(64, 0x55),
      repoId: "repo-\u4e2d\u6587",
      innerCursor: "v3.inner-\ud83d\udd11",
      expectedHex: "914bdc0ce3c623ef8f0afdc9024c1e350820002dfb6095902932498d34158f87",
    },
    {
      name: "long-131B-utf8",
      key: Buffer.alloc(131, 0xaa),
      repoId: "repo-canonical",
      innerCursor: "v3.inner-\u6e38\u6807",
      expectedHex: "807712c1a82eec86e3ebd2c77a1a946667b4fafeb97fa9c5be7ffb4a90639f27",
    },
  ] as const;

  const baselineWrapped = new Map<string, string>();
  for (const vector of vectors) {
    const wrapped = wrapFleetTokenUsageDetailCursor(vector.key, vector.repoId, vector.innerCursor);
    const sigPart = wrapped.split(".")[1]!;
    const actualHex = Buffer.from(sigPart, "base64url").toString("hex");
    assert.equal(actualHex, vector.expectedHex, `${vector.name} must match RFC 2104 test vector`);
    assert.equal(
      actualHex,
      createHmac("sha256", vector.key).update(`f3\0${vector.repoId}\0${vector.innerCursor}`, "utf8").digest("hex"),
      `${vector.name} must match node:crypto createHmac`,
    );
    assert.equal(unwrapFleetTokenUsageDetailCursor(vector.key, vector.repoId, wrapped), vector.innerCursor);
    baselineWrapped.set(vector.name, wrapped);
  }

  const nowIso = "2026-11-21T12:00:00.000Z",
    testSecret = "cursor-hmac-blocksize-regression-secret",
    d1 = makeDispatchEvent(1, "dispatch_00000000000000000000cc01", "sess-c1", "2026-11-21T11:00:00.000Z"),
    d2 = makeDispatchEvent(2, "dispatch_00000000000000000000cc02", "sess-c2", "2026-11-21T11:05:00.000Z"),
    rows: ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"] = [
      { event: d2, metrics: null, endedAt: null, outcome: null },
      { event: d1, metrics: null, endedAt: null, outcome: null },
    ],
    projection: TokenUsageDetailProjection = {
      readRuntimeDispatchPage: (query) => {
        const startIndex = query.cursor ? 1 : 0,
          slice = rows.slice(startIndex, startIndex + query.limit);
        return {
          rows: slice,
          done: startIndex + slice.length >= rows.length,
          nextCursor:
            startIndex + slice.length < rows.length
              ? {
                  startedAt: slice.at(-1)!.event.payload.startedAt!,
                  dispatchId: slice.at(-1)!.event.payload.dispatchId,
                }
              : null,
        };
      },
      readDispatchLifecycle: () => ({ status: "ready", watermark: 2, sourceRevision: 2, rows: [], nextCursor: null }),
      readRuntimeSessionEventsByType: () => [],
    },
    pricing = makePricing("2026-11-20", "1111111111111111", 1.0),
    pageAt64 = readTokenUsageDetailPage({
      repoId: "repo-canonical",
      now: nowIso,
      range: "today",
      member: { kind: "agent", agentId: "agent-app" },
      limit: 1,
      cursorSecret: testSecret,
      pricing,
      entityLabel: () => null,
      projection,
      cut: { status: "ready", watermark: 2, sourceRevision: 2 },
    }),
    cursorAt64 = pageAt64.page!.nextCursor!;

  const mutablePageSizes = storageReadPolicy.defaultValue.pageSizes as { sessions: number };
  const originalSessionsPageSize = mutablePageSizes.sessions;
  try {
    for (const mutatedSize of [100, 16]) {
      mutablePageSizes.sessions = mutatedSize;
      for (const vector of vectors) {
        const wrappedMutated = wrapFleetTokenUsageDetailCursor(vector.key, vector.repoId, vector.innerCursor);
        assert.equal(
          wrappedMutated,
          baselineWrapped.get(vector.name),
          `${vector.name} signature must not depend on pageSizes.sessions=${mutatedSize}`,
        );
        assert.equal(
          unwrapFleetTokenUsageDetailCursor(vector.key, vector.repoId, baselineWrapped.get(vector.name)!),
          vector.innerCursor,
        );
      }
      const pageMutated = readTokenUsageDetailPage({
        repoId: "repo-canonical",
        now: nowIso,
        range: "today",
        member: { kind: "agent", agentId: "agent-app" },
        limit: 1,
        cursorSecret: testSecret,
        pricing,
        entityLabel: () => null,
        projection,
        cut: { status: "ready", watermark: 2, sourceRevision: 2 },
      });
      assert.equal(pageMutated.page!.nextCursor, cursorAt64);
      assert.equal(
        isValidTokenUsageDetailCursor(cursorAt64, {
          repoId: "repo-canonical",
          nowMs: Date.parse(nowIso),
          cursorSecret: testSecret,
          pricingVersion: "2026-11-20",
          pricingFingerprint: "1111111111111111",
        }),
        true,
      );
    }
  } finally {
    mutablePageSizes.sessions = originalSessionsPageSize;
  }
});

test("readTokenUsageDetailPage decouples capped and timed_out outcomes from failed via both view and pinned reconstruction", () => {
  const nowIso = "2026-11-16T12:00:00.000Z",
    cappedId = "dispatch_00000000000000000000dd01",
    stalledId = "dispatch_00000000000000000000dd02",
    failedId = "dispatch_00000000000000000000dd03",
    pinnedStalledId = "dispatch_00000000000000000000dd04",
    pinnedStallSession = "runtime-pinned-stall",
    rows: ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"] = [
      {
        ...makeDispatchEvent(1, cappedId, "runtime-cap", "2026-11-16T09:00:00.000Z"),
        event: makeDispatchEvent(1, cappedId, "runtime-cap", "2026-11-16T09:00:00.000Z"),
        metrics: {
          inputTokens: 500,
          cacheReadTokens: 0,
          outputTokens: 100,
          totalTokens: 600,
          toolCallCount: 2,
          usageUnavailable: false,
        },
        endedAt: "2026-11-16T09:02:00.000Z",
        outcome: "failed",
        reasonCode: "runtime_spend_cap_exceeded",
        attemptClassification: "worker_stop",
        attemptReason: "Dispatch stopped at its token limit: 600 tokens consumed (limit 500).",
      },
      {
        event: makeDispatchEvent(2, stalledId, "runtime-stall", "2026-11-16T09:05:00.000Z"),
        metrics: {
          inputTokens: 300,
          cacheReadTokens: 0,
          outputTokens: 50,
          totalTokens: 350,
          toolCallCount: 1,
          usageUnavailable: false,
        },
        endedAt: "2026-11-16T09:10:00.000Z",
        outcome: "failed",
        reasonCode: null,
        attemptClassification: "dispatch_stalled",
        attemptReason: "Dispatch stalled after 300000 ms without provider or workspace progress.",
      },
      {
        event: makeDispatchEvent(3, failedId, "runtime-fail", "2026-11-16T09:15:00.000Z"),
        metrics: {
          inputTokens: 200,
          cacheReadTokens: 0,
          outputTokens: 50,
          totalTokens: 250,
          toolCallCount: 1,
          usageUnavailable: false,
        },
        endedAt: "2026-11-16T09:16:00.000Z",
        outcome: "failed",
        reasonCode: null,
        attemptClassification: "gate_red",
        attemptReason: "Tests failed with exit 1.",
      },
      {
        event: makeDispatchEvent(4, pinnedStalledId, pinnedStallSession, "2026-11-16T09:20:00.000Z"),
        metrics: {
          inputTokens: 400,
          cacheReadTokens: 0,
          outputTokens: 100,
          totalTokens: 500,
          toolCallCount: 1,
          usageUnavailable: false,
        },
        endedAt: "2026-11-16T09:25:00.000Z",
        outcome: "failed",
      },
    ];
  const makeView = (rev: number, dispatchId: string, runtimeSessionId: string): DispatchLifecycleView => {
    const req = makeDispatchEvent(rev, dispatchId, runtimeSessionId, "2026-11-16T09:00:00.000Z");
    const out: Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_outcome_observed" }> = {
      schema: "agent-runtime-event/v1",
      type: "runtime_session_outcome_observed",
      eventId: `ev-out-${dispatchId}`,
      opId: `op-out-${dispatchId}`,
      workspaceRevision: rev + 10,
      occurredAt: "2026-11-16T09:10:00.000Z",
      actor: { principal: { personId: "person-a" }, executor: null },
      source: "local",
      payload: {
        runtimeSessionId,
        dispatchId,
        outcome: "failed",
        exitCode: 1,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
      },
    };
    let group: DispatchLifecycleGroup | null = null;
    for (const ev of [req, out]) {
      const step = reduceDispatchLifecycle(group, ev);
      if (step.kind === "applied") group = step.group;
    }
    return dispatchLifecycleView(group!, dispatchId);
  };
  const views = new Map<string, DispatchLifecycleView>([
    [cappedId, makeView(1, cappedId, "runtime-cap")],
    [stalledId, makeView(2, stalledId, "runtime-stall")],
    [failedId, makeView(3, failedId, "runtime-fail")],
  ]);
  const pinnedOutcomeEvent: Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_outcome_observed" }> = {
    schema: "agent-runtime-event/v1",
    type: "runtime_session_outcome_observed",
    eventId: "ev-out-pinned-stall",
    opId: "op-out-pinned-stall",
    workspaceRevision: 15,
    occurredAt: "2026-11-16T09:25:00.000Z",
    actor: { principal: { personId: "person-a" }, executor: null },
    source: "local",
    payload: {
      runtimeSessionId: pinnedStallSession,
      dispatchId: pinnedStalledId,
      outcome: "failed",
      exitCode: null,
      resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
      result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
      attempt: {
        classification: "dispatch_stalled",
        reason: "Dispatch stalled after 300000 ms without provider or workspace progress.",
      },
    },
  };
  const projection: TokenUsageDetailProjection = {
    readRuntimeDispatchPage: () => ({ rows, done: true, nextCursor: null }),
    readDispatchLifecycle: ({ dispatchIds }) => ({
      status: "ready",
      watermark: 20,
      sourceRevision: 20,
      rows: (dispatchIds ?? []).flatMap((id) => {
        const v = views.get(id);
        return v ? [v] : [];
      }),
      nextCursor: null,
    }),
    readRuntimeSessionEventsByType: (sessionId) => (sessionId === pinnedStallSession ? [pinnedOutcomeEvent] : []),
  };
  const result = readTokenUsageDetailPage({
    repoId: "repo-canonical",
    now: nowIso,
    range: "today",
    member: { kind: "agent", agentId: "agent-app" },
    limit: 10,
    cursorSecret: "secret-fixture-bytes-000000000000",
    pricing: makePricing("2026-11-20", "1111111111111111", 1.0),
    entityLabel: () => null,
    projection,
    cut: { status: "ready", watermark: 20, sourceRevision: 20 },
  });
  const byDispatch = new Map(result.sessions.map((s) => [s.dispatchId, s.outcome]));
  assert.equal(byDispatch.get(cappedId), "capped");
  assert.equal(byDispatch.get(stalledId), "timed_out");
  assert.equal(byDispatch.get(failedId), "failed");
  assert.equal(byDispatch.get(pinnedStalledId), "timed_out");
});
