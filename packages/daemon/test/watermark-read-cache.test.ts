// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { buildEntityKindCatalog, INITIAL_SETTINGS_V1, type EntityKindCatalogV1 } from "@harness-anything/kernel";
import { summarizeWorkspace } from "@harness-anything/kernel/internal/domain/workspace-summary.ts";
import { agentRuntimeTokenUsageReadHandlers } from "../src/daemon-host/agent-runtime-token-usage.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { closeCell } from "../src/daemon-host/daemon-host-registry.ts";
import type { DaemonHostApiContext, DaemonHostRegistryContext } from "../src/daemon-host/daemon-host-context.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";
import { daemonSettingsRead } from "../src/daemon-host/protocol/daemon-settings-read-types.ts";
import { encodeJsonRpcFrame, preSerializedResultJsonOf } from "../src/daemon-host/protocol/json-rpc-encoding.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import type { DaemonHost } from "../src/daemon-host/daemon-host-types.ts";
import type { RepoCell, RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import {
  createRepoWatermarkReadCache,
  isWatermarkCachedReadMethod,
  observeRepoStatusForWatermarkCache,
  type RepoWatermarkReadCache,
} from "../src/daemon-host/watermark-read-cache.ts";

function makeAuth(personId: string, extras: Partial<DaemonAuthenticationContext> = {}): DaemonAuthenticationContext {
  return {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
    oidcPrincipal: {
      provider: {} as never,
      personId,
      subject: `sub:${personId}`,
      azp: "harness-cli",
      scopes: ["openid", "profile"],
      expiresAt: Date.now() + 60_000,
      accessToken: `tok:${personId}`,
      authority: { url: "http://127.0.0.1:8080" },
    },
    ...extras,
  };
}

function makeStatus(overrides: Partial<RepoCellStatus> = {}): RepoCellStatus {
  return {
    repoId: "repo-alpha",
    rootDir: "/tmp/repo-alpha",
    mode: "local",
    state: "attached",
    projectionReadable: true,
    generation: 1,
    queueDepth: 0,
    projectionWatermark: 10,
    ledgerRevision: 10,
    lastError: null,
    causeClass: null,
    recoveryMs: 0,
    materialization: null,
    ...overrides,
  };
}

function makeWorkspaceSummary(watermark: number, status: "ready" | "pending" = "ready") {
  return {
    schema: "daemon.workspace-summary/v1" as const,
    ok: true as const,
    status,
    ...summarizeWorkspace([], []),
    watermark,
    sourceRevision: watermark,
    warnings: [],
  };
}

function makeMinimalCatalogSnapshot(repoId: string) {
  return {
    schema: "gui-catalog-snapshot/v2" as const,
    ok: true as const,
    status: "ready" as const,
    repoId,
    observedAt: "2026-12-11T00:00:00.000Z",
    catalogDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    defaults: { verticalId: "coding", presetId: "coding-standard", profileId: null, locale: "en" },
    presets: [],
    verticals: [],
    templates: [],
    scaffolds: { task: [], repository: [] },
    bundledAgents: [],
    settingsFields: [],
    settingsGroups: [],
    gateMappings: {
      adapters: ["none"],
      appliesTo: ["task"],
      adapterFields: { none: [] },
      governanceFields: [],
      governableAdapters: [],
    },
  };
}

function makeEmptyTokenUsage(watermark: number) {
  const emptyProjection = {
    readCut: () => ({ status: "ready" as const, watermark, sourceRevision: watermark }),
    getEntity: () => null,
    readRuntimeDispatchPage: () => ({
      status: "ready" as const,
      watermark,
      sourceRevision: watermark,
      rows: [],
      done: true,
      nextCursor: null,
    }),
    readTaskIndex: () => ({ status: "ready" as const, watermark, sourceRevision: watermark, rows: [], page: null }),
    readDispatchLifecycle: () => ({
      status: "ready" as const,
      watermark,
      sourceRevision: watermark,
      rows: [],
      nextCursor: null,
    }),
    readRuntimeSessionEventsByType: () => [],
    readTaskSubmissionOperation: () => null,
    readTaskOperation: () => null,
    readTaskCompletion: () => null,
    readEventList: () => ({ status: "ready" as const, watermark, sourceRevision: watermark, events: [], page: null }),
    readRuntimeDispatchesByAttemptGroup: () => [],
  };
  return agentRuntimeTokenUsageReadHandlers({
    rootDir: "/tmp/repo-alpha",
    now: () => "2026-12-11T00:00:00.000Z",
    projection: emptyProjection as never,
    cellCodedError: hostCodedError,
  })["repo.agentRuntime.tokenUsage"]({ range: "7d" });
}

function makeRepositoryApiFixture(options: {
  readonly cache?: RepoWatermarkReadCache;
  readonly getStatus: () => RepoCellStatus;
  readonly onRead: (method: string, payload: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly onRun?: (action: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly onAuthorize?: (personId: string) => boolean;
  readonly onBinding?: (auth: DaemonAuthenticationContext) => Promise<void>;
  readonly catalogSnapshot?: () => Promise<unknown>;
}) {
  const repoId = options.getStatus().repoId;
  const cache = options.cache ?? createRepoWatermarkReadCache();
  let authorizeCalls = 0;
  const cell = {
    status: options.getStatus,
    read: async (method: string, payload: Readonly<Record<string, unknown>> = {}) => options.onRead(method, payload),
    run: async (action: Readonly<Record<string, unknown>>) =>
      options.onRun ? options.onRun(action) : { outcome: "applied", opId: "op-1", revision: 11 },
    catalog: {
      snapshot: async () => (options.catalogSnapshot ? options.catalogSnapshot() : makeMinimalCatalogSnapshot(repoId)),
      preset: async () => ({ ok: true }),
      reread: async () => ({ ok: true }),
    },
  } as unknown as RepoCell;
  const closeController = new AbortController();
  const context = {
    input: { userRoot: "/tmp/harness-test-user-root-unused", daemonId: "daemon-test" },
    cells: new Map([[repoId, cell]]),
    warming: new Map(),
    unavailable: new Map(),
    watermarkReadCache: cache,
    closeSignal: closeController.signal,
    requireHostMode: () => undefined,
    admitHostMode: () => ({ ok: true }),
    attemptHostRecovery: async () => undefined,
    hostCodedError,
    binding: async (_rootDir: string, auth: DaemonAuthenticationContext) => {
      if (options.onBinding) await options.onBinding(auth);
      const personId = auth.oidcPrincipal?.personId ?? auth.executionPrincipal?.personId ?? "owner";
      const provider = {
        policyRef: "test-auth@1",
        authority: "test-auth",
        deniedReasonCode: "policy_denied",
        authorize: async () => {
          authorizeCalls += 1;
          const allowed = options.onAuthorize ? options.onAuthorize(personId) : true;
          return {
            outcome: allowed ? ("allowed" as const) : ("denied" as const),
            reasonCode: allowed ? "allowed" : "policy_denied",
          };
        },
      };
      return {
        actor: { principal: { personId }, executor: null },
        source: "local",
        identityAuthorization: {
          session: {
            provider,
            personId,
            accessToken: auth.oidcPrincipal?.accessToken ?? `tok:${personId}`,
            url: "http://127.0.0.1:8080",
            realm: "harness",
            clientId: "harness-center",
          },
        },
      };
    },
    now: () => "2026-12-11T00:00:00.000Z",
    point: () => ({ daemonId: "daemon-test", pid: process.pid, startedAt: "2026-12-11T00:00:00.000Z" }),
    fleetVersionWarnings: new Map(),
    fleetCenter: null,
    scheduleScheduler: { refresh: async () => undefined },
  } as unknown as DaemonHostApiContext;
  return {
    api: createDaemonHostRepositoryApi(context),
    cache,
    context,
    cell,
    authorizeCalls: () => authorizeCalls,
  };
}

test("repo.entity.kinds.read hits cache with 0 loader calls and reuses pre-serialized JSON end-to-end through json-rpc-server", async () => {
  const status = makeStatus({ generation: 1, projectionWatermark: 10, ledgerRevision: 10 });
  let readCalls = 0;
  const catalog: EntityKindCatalogV1 = buildEntityKindCatalog([], 1);
  const { api, cache } = makeRepositoryApiFixture({
    getStatus: () => status,
    onRead: async (method) => {
      readCalls += 1;
      assert.equal(method, "repo.entity.kinds.read");
      return catalog;
    },
  });

  const auth = makeAuth("person-alice");
  const requests: boolean[] = [],
    traffic: boolean[] = [];
  const protocol = createJsonRpcProtocolServer({
    recordRequest(entry) {
      if (entry.method === "repo.entity.kinds.read") requests.push(entry.ok);
    },
    recordTraffic(entry) {
      if (entry.method === "repo.entity.kinds.read") traffic.push(entry.ok);
    },
    host: {
      read: api.read,
      status: () => ({ daemonId: "d", pid: process.pid, repos: [], summary: "" }),
      parkedWaitSignal: new AbortController().signal,
    } as unknown as DaemonHost,
    build: { loadedBuildId: null, commit: null, builtAt: null },
    authContext: auth,
    emit: async () => undefined,
  });

  await protocol.handle({
    jsonrpc: "2.0",
    id: "hello",
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion },
  });

  const writtenFrames: string[] = [];
  const first = await protocol.handle(
    {
      jsonrpc: "2.0",
      id: "req-1",
      method: "repo.entity.kinds.read",
      params: { repo: { repoId: "repo-alpha" } },
    },
    {
      frameReceivedAt: Date.now(),
      writeResponse: (response) => {
        const frame = encodeJsonRpcFrame(response);
        writtenFrames.push(frame);
        return Buffer.byteLength(frame, "utf8");
      },
    },
  );
  assert.equal(readCalls, 1);
  assert.equal(cache.stats().misses, 1);
  assert.equal(cache.stats().hits, 0);
  const firstResult = (first as { readonly result: EntityKindCatalogV1 }).result;
  const preSerialized = preSerializedResultJsonOf(firstResult);
  assert.ok(preSerialized !== null);
  assert.equal(preSerialized, JSON.stringify(catalog));

  // Verify the 2nd request triggers 0 loader calls AND never calls JSON.stringify on the cached catalog payload.
  const originalStringify = JSON.stringify;
  let stringifiedCatalog = false;
  JSON.stringify = ((value: unknown, replacer?: unknown, space?: unknown) => {
    if (
      value === firstResult ||
      (typeof value === "object" &&
        value !== null &&
        "result" in value &&
        (value as { result: unknown }).result === firstResult)
    ) {
      stringifiedCatalog = true;
    }
    return originalStringify(value, replacer as never, space as never);
  }) as typeof JSON.stringify;
  try {
    const second = await protocol.handle(
      {
        jsonrpc: "2.0",
        id: "req-2",
        method: "repo.entity.kinds.read",
        params: { repo: { repoId: "repo-alpha" } },
      },
      {
        frameReceivedAt: Date.now(),
        writeResponse: (response) => {
          const frame = encodeJsonRpcFrame(response);
          writtenFrames.push(frame);
          return Buffer.byteLength(frame, "utf8");
        },
      },
    );
    assert.equal((second as { readonly result: EntityKindCatalogV1 }).result, firstResult);
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(stringifiedCatalog, false, "cache hit must bypass JSON.stringify of the cached result payload");
  assert.equal(readCalls, 1);
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().misses, 1);
  assert.equal(writtenFrames.length, 2);
  assert.deepEqual(JSON.parse(writtenFrames[0]!).result, catalog);
  assert.deepEqual(JSON.parse(writtenFrames[1]!).result, catalog);
  assert.equal(JSON.parse(writtenFrames[1]!).id, "req-2");
  await protocol.handle({
    jsonrpc: "2.0",
    id: "bad-params",
    method: "repo.entity.kinds.read",
    params: {},
  });
  // Invalid params fail before repository binding, so only transport records that rejection.
  assert.deepEqual(requests, [true, true]);
  assert.deepEqual(traffic, [true, true, false]);
});

test("watermark advance (+1), generation switch, invalidateRepo, closeCell, and projection-rebuild trigger cache miss and fresh read", async () => {
  let status = makeStatus({ generation: 1, projectionWatermark: 10, ledgerRevision: 10 });
  let readCalls = 0;
  const { api, cache, context } = makeRepositoryApiFixture({
    getStatus: () => status,
    onRead: async () => {
      readCalls += 1;
      return makeWorkspaceSummary(status.projectionWatermark ?? 0);
    },
  });
  const auth = makeAuth("person-alice");

  const r1 = await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  const r2 = await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(readCalls, 1);
  assert.equal(r1.watermark, 10);
  assert.equal(r2, r1);

  // 1. Advance watermark (+1) -> miss + fresh read.
  status = makeStatus({ generation: 1, projectionWatermark: 11, ledgerRevision: 11 });
  const r3 = await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(readCalls, 2);
  assert.equal(r3.watermark, 11);

  // 2. Switch generation at same watermark -> miss + fresh read.
  status = makeStatus({ generation: 2, projectionWatermark: 11, ledgerRevision: 11 });
  const r4 = await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(readCalls, 3);
  assert.notEqual(r4, r3);

  // 3. Explicit invalidateRepo -> entries evicted, next read misses.
  const removed = cache.invalidateRepo("repo-alpha");
  assert.ok(removed >= 1);
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().bytes, 0);
  await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(readCalls, 4);

  // 4. projection-rebuild invalidates repo cache immediately.
  assert.equal(cache.stats().entries, 1);
  await api.run("repo-alpha", { kind: "projection-rebuild" }, auth);
  assert.equal(cache.stats().entries, 0);
  await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(readCalls, 5);

  // 5. closeCell invalidates repo cache.
  assert.equal(cache.stats().entries, 1);
  let closed = false;
  const registryContext = {
    cells: new Map([
      [
        "repo-alpha",
        {
          close: async () => {
            closed = true;
          },
        },
      ],
    ]),
    watermarkReadCache: cache,
    scheduleScheduler: { refresh: async () => undefined },
  } as unknown as DaemonHostRegistryContext;
  await closeCell(registryContext, "repo-alpha");
  assert.equal(closed, true);
  assert.equal(cache.stats().entries, 0);

  // 6. observeRepoStatusForWatermarkCache invalidates on watermark/generation/detach transitions without spurious drops on identical cuts.
  const observe = observeRepoStatusForWatermarkCache(cache, "repo-alpha");
  await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(cache.stats().entries, 1);
  observe(status);
  observe({ ...status, queueDepth: 1 });
  assert.equal(cache.stats().entries, 1);
  observe({ ...status, projectionWatermark: 12, ledgerRevision: 12 });
  assert.equal(cache.stats().entries, 0);
  void context;
});

test("pending projection results and lagging cuts are never cached", async () => {
  let status = makeStatus({ generation: 1, projectionWatermark: 10, ledgerRevision: 10 });
  let readCalls = 0;
  let resultStatus: "ready" | "pending" = "pending";
  const { api, cache } = makeRepositoryApiFixture({
    getStatus: () => status,
    onRead: async () => {
      readCalls += 1;
      return makeWorkspaceSummary(10, resultStatus);
    },
  });
  const auth = makeAuth("person-alice");

  const pending = await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(pending.status, "pending");
  assert.equal(cache.stats().entries, 0);

  // Lagging cut (projectionWatermark < ledgerRevision) bypasses cache even if result says ready.
  resultStatus = "ready";
  status = makeStatus({ generation: 1, projectionWatermark: 10, ledgerRevision: 12 });
  await api.read("repo-alpha", "repo.workspace.summary.read", {}, auth);
  assert.equal(readCalls, 2);
  assert.equal(cache.stats().entries, 0);
});

test("different principals never share cached entries and authorization always runs before cache lookup", async () => {
  const status = makeStatus({ generation: 1, projectionWatermark: 10, ledgerRevision: 10 });
  let readCalls = 0;
  let denyBob = false;
  const { api, cache, authorizeCalls } = makeRepositoryApiFixture({
    getStatus: () => status,
    onAuthorize: (personId) => !(denyBob && personId === "person-bob"),
    onRead: async () => {
      readCalls += 1;
      return buildEntityKindCatalog([], readCalls);
    },
  });

  const alice = makeAuth("person-alice");
  const bob = makeAuth("person-bob");

  const aliceFirst = await api.read("repo-alpha", "repo.entity.kinds.read", {}, alice);
  const aliceSecond = await api.read("repo-alpha", "repo.entity.kinds.read", {}, alice);
  assert.equal(readCalls, 1);
  assert.equal(aliceSecond, aliceFirst);
  assert.equal(authorizeCalls(), 2, "authorization must run on every request including cache hits");

  // Bob must NOT receive Alice's cached entry.
  const bobFirst = await api.read("repo-alpha", "repo.entity.kinds.read", {}, bob);
  assert.equal(readCalls, 2);
  assert.notEqual(bobFirst, aliceFirst);
  assert.equal(bobFirst.declarationRevision, 2);

  // Once Bob's authorization is revoked, authorizeTaskScopedRepositoryRead runs BEFORE cache and rejects
  // even though Bob already has a warm cached entry at the same watermark.
  denyBob = true;
  await assert.rejects(
    () => api.read("repo-alpha", "repo.entity.kinds.read", {}, bob),
    (error: unknown) => (error as { readonly code?: string })?.code === "authorization_denied",
  );
  assert.equal(authorizeCalls(), 4);
  assert.equal(cache.stats().hits, 1);
});

test("single-flight deduplication executes loader strictly once for 10 concurrent identical requests (singleFlightCoalesced === 9)", async () => {
  const cache = createRepoWatermarkReadCache();
  let loaderCalls = 0;
  let releaseLoader!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLoader = resolve;
  });

  const key = {
    repoId: "repo-alpha",
    generation: 1,
    watermark: 42,
    method: "repo.entity.kinds.read",
    principalScopeKey: "person-alice",
    params: {},
  };

  const promises = Array.from({ length: 10 }, () =>
    cache.getOrLoad(key, async () => {
      loaderCalls += 1;
      await gate;
      return { ok: true, status: "ready", watermark: 42, payload: "shared" };
    }),
  );

  releaseLoader();
  const entries = await Promise.all(promises);

  assert.equal(loaderCalls, 1);
  for (const entry of entries) {
    assert.equal(entry, entries[0]);
    assert.equal(entry.serializedJson, JSON.stringify(entries[0]!.result));
  }
  const stats = cache.stats();
  assert.equal(stats.misses, 1);
  assert.equal(stats.singleFlightCoalesced, 9);
  assert.equal(stats.hits, 0);
  assert.equal(stats.entries, 1);

  // Follow-up sequential request hits cache without calling loader.
  const hit = await cache.getOrLoad(key, async () => {
    loaderCalls += 1;
    return { ok: true, status: "ready", watermark: 42, payload: "never" };
  });
  assert.equal(loaderCalls, 1);
  assert.equal(hit, entries[0]);
  assert.equal(cache.stats().hits, 1);
});

test("invalidateRepo during an in-flight load prevents stale backfill while resolving the in-flight caller cleanly", async () => {
  const cache = createRepoWatermarkReadCache();
  let releaseLoader!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLoader = resolve;
  });

  const key = {
    repoId: "repo-alpha",
    generation: 1,
    watermark: 10,
    method: "repo.workspace.summary.read",
    principalScopeKey: "person-alice",
  };
  const inFlight = cache.getOrLoad(key, async () => {
    await gate;
    return makeWorkspaceSummary(10);
  });

  cache.invalidateRepo("repo-alpha");
  releaseLoader();

  const resolved = await inFlight;
  assert.equal(resolved.result.watermark, 10);
  assert.equal(cache.stats().entries, 0, "invalidated in-flight load must not backfill the cache");
});

test("dual-limit bounded LRU enforces maxEntries and maxBytes and bypasses oversized entries (> maxEntryBytes) without evicting existing entries", async () => {
  // 1. maxEntries LRU eviction order (touching A promotes A so B is evicted before A).
  const entryCache = createRepoWatermarkReadCache({ maxEntries: 2, maxBytes: 1024 * 1024, maxEntryBytes: 1024 * 1024 });
  const keyFor = (id: string) => ({
    repoId: "repo-alpha",
    generation: 1,
    watermark: 1,
    method: "repo.workspace.summary.read",
    principalScopeKey: id,
  });
  let loads = 0;
  const loadValue = (tag: string) => async () => {
    loads += 1;
    return { ok: true, status: "ready", tag };
  };

  await entryCache.getOrLoad(keyFor("A"), loadValue("A"));
  await entryCache.getOrLoad(keyFor("B"), loadValue("B"));
  // Promote A to MRU.
  await entryCache.getOrLoad(keyFor("A"), loadValue("A-unused"));
  assert.equal(loads, 2);
  // Insert C -> must evict B, keeping A and C.
  await entryCache.getOrLoad(keyFor("C"), loadValue("C"));
  assert.equal(entryCache.stats().entries, 2);
  assert.equal(entryCache.stats().evictions, 1);

  // A must still hit; B must miss.
  await entryCache.getOrLoad(keyFor("A"), loadValue("A-unused"));
  assert.equal(loads, 3);
  await entryCache.getOrLoad(keyFor("B"), loadValue("B-reloaded"));
  assert.equal(loads, 4);
  assert.equal(entryCache.stats().entries, 2);

  // 2. maxBytes eviction + maxEntryBytes bypass without evicting existing entries.
  const byteCache = createRepoWatermarkReadCache({ maxEntries: 10, maxBytes: 260, maxEntryBytes: 160 });
  const e1 = await byteCache.getOrLoad(keyFor("e1"), async () => ({ ok: true, pad: "a".repeat(80) }));
  const e2 = await byteCache.getOrLoad(keyFor("e2"), async () => ({ ok: true, pad: "b".repeat(80) }));
  assert.ok(e1.byteLength <= 160 && e2.byteLength <= 160);
  assert.equal(byteCache.stats().entries, 2);
  assert.ok(byteCache.stats().bytes <= 260);

  // Oversized entry (> maxEntryBytes = 160) must be served without caching and without evicting e1/e2.
  const evictionsBefore = byteCache.stats().evictions;
  const huge = await byteCache.getOrLoad(keyFor("huge"), async () => ({ ok: true, pad: "x".repeat(220) }));
  assert.ok(huge.byteLength > 160);
  assert.equal(byteCache.stats().entries, 2);
  assert.equal(byteCache.stats().evictions, evictionsBefore);

  // Normal entry pushing totalBytes > maxBytes (260) evicts oldest LRU entry (e1).
  await byteCache.getOrLoad(keyFor("e3"), async () => ({ ok: true, pad: "c".repeat(80) }));
  assert.ok(byteCache.stats().bytes <= 260);
  assert.equal(byteCache.stats().entries, 2);
  assert.equal(byteCache.stats().evictions, evictionsBefore + 1);
});

test("non-whitelisted live methods (fleet overview, catalog snapshot, tokenUsage, settings, tasks.list, home) are never cached by watermark", async () => {
  for (const method of [
    "repo.fleet.overview.read",
    "repo.gui.catalog.snapshot",
    "repo.agentRuntime.tokenUsage",
    "daemon.gui.home.read",
    "repo.settings.read",
    "repo.tasks.list",
  ] as const) {
    assert.equal(isWatermarkCachedReadMethod(method), false, `${method} must NOT be watermark-cached`);
  }
  for (const method of [
    "repo.entity.kinds.read",
    "repo.vertical.declaration.read",
    "repo.workspace.summary.read",
  ] as const) {
    assert.equal(isWatermarkCachedReadMethod(method), true, `${method} must be watermark-cached`);
  }

  const status = makeStatus({ generation: 1, projectionWatermark: 10, ledgerRevision: 10 });
  let catalogCalls = 0;
  let tokenUsageCalls = 0;
  let settingsCalls = 0;
  let taskListCalls = 0;
  const { api, cache } = makeRepositoryApiFixture({
    getStatus: () => status,
    catalogSnapshot: async () => {
      catalogCalls += 1;
      return makeMinimalCatalogSnapshot("repo-alpha");
    },
    onRead: async (method) => {
      if (method === "repo.agentRuntime.tokenUsage") {
        tokenUsageCalls += 1;
        return makeEmptyTokenUsage(10);
      }
      if (method === "repo.settings.read") {
        settingsCalls += 1;
        return daemonSettingsRead(INITIAL_SETTINGS_V1, 1, "initial", []);
      }
      if (method === "repo.tasks.list") {
        taskListCalls += 1;
        return {
          ok: true,
          status: "ready",
          watermark: 10,
          sourceRevision: 10,
          rows: [],
          invalidRows: [],
          warnings: [],
          page: { limit: 50, cursor: null, nextCursor: null },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  });

  const auth = makeAuth("person-alice");
  await api.read("repo-alpha", "repo.gui.catalog.snapshot", {}, auth);
  await api.read("repo-alpha", "repo.gui.catalog.snapshot", {}, auth);
  assert.equal(catalogCalls, 2);

  await api.read("repo-alpha", "repo.agentRuntime.tokenUsage", {}, auth);
  await api.read("repo-alpha", "repo.agentRuntime.tokenUsage", {}, auth);
  assert.equal(tokenUsageCalls, 2);

  await api.read("repo-alpha", "repo.settings.read", {}, auth);
  await api.read("repo-alpha", "repo.settings.read", {}, auth);
  assert.equal(settingsCalls, 2);

  await api.read("repo-alpha", "repo.tasks.list", { statusSource: "raw" }, auth);
  await api.read("repo-alpha", "repo.tasks.list", { statusSource: "raw" }, auth);
  assert.equal(taskListCalls, 2);

  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().hits, 0);
  assert.equal(cache.stats().misses, 0);
});
