// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import {
  activateEmptyCanonicalGeneration,
  openReplicaProjection,
  openSqliteEventStore,
  startBaseBackup,
  type BaseBackupArchive,
  type ReplicationPosition,
} from "@harness-anything/storage";
import { listenFleetTls } from "../src/daemon-host/fleet/center-listener.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { createCenterSnapshotWarmer, snapshotWarmAction } from "../src/daemon-host/fleet/center-snapshot-warmer.ts";
import type { CachedBackupEntry } from "../src/daemon-host/fleet/snapshot-segments.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeSelfSignedTls(dir: string): { readonly key: Buffer; readonly cert: Buffer; readonly ca: Buffer } {
  mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, "tls.key");
  const certFile = path.join(dir, "tls.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const key = readFileSync(keyFile);
  const cert = readFileSync(certFile);
  return { key, cert, ca: cert };
}

function makeCachedEntry(overrides: Partial<CachedBackupEntry> = {}): CachedBackupEntry {
  return {
    snapshotId: "snap-1",
    repoId: "repo-warm",
    mode: "split",
    format: "v4",
    segmentRevision: 0,
    archive: Promise.resolve({} as BaseBackupArchive),
    directory: "/tmp/snap-1",
    controller: new AbortController(),
    queueListeners: new Map(),
    users: 0,
    building: false,
    retired: false,
    acked: false,
    createdAtMs: 1_000,
    expiresAtMs: 100_000,
    size: 1024,
    positionHistory: "hist-1",
    positionSequence: 10,
    positionRevision: 10,
    queueStatus: null,
    releaseRetention: () => undefined,
    ...overrides,
  };
}

async function seedWarmRepo(root: string, repoId: string) {
  const repoRoot = path.join(root, "center-repo");
  mkdirSync(repoRoot, { recursive: true });
  activateEmptyCanonicalGeneration({ rootInput: repoRoot, repoId });
  const ledgerPath = path.join(repoRoot, ".harness", "store", "generations", "3", "ledger.sqlite");
  const projectionPath = path.join(repoRoot, ".harness", "cache", "task.sqlite");
  const fence = { repoId, holder: "center-primary", epoch: 1 };
  const actor = { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "codex" } };
  let nextRev = 1;

  const catchUpProjection = async () => {
    const projection = openReplicaProjection({ repoId, rootDir: repoRoot, ledgerPath, projectionPath, generation: 3 });
    try {
      await projection.projection.catchUpAsync!();
    } finally {
      projection.close();
    }
  };

  const appendTask = async (taskId: string, title: string) => {
    const rev = nextRev;
    nextRev += 1;
    const store = openSqliteEventStore({ repoId, databasePath: ledgerPath, generation: 3 });
    try {
      store.appendCommand({
        fence,
        intent: { opId: `op_${rev}`, intentDigest: `sha256:${sha256(`op_${rev}`)}`, summary: `create ${taskId}` },
        events: [
          {
            schema: "task-event/v1",
            eventId: `ev_${rev}`,
            opId: `op_${rev}`,
            taskId,
            type: "task_created",
            occurredAt: "2026-12-07T00:00:00.000Z",
            actor,
            source: "local",
            workspaceRevision: rev,
            payload: {
              task: {
                schema: "task/v2",
                taskId,
                title,
                taskClass: "standard",
                status: "planned",
                graph: REPLAY_TASK_GRAPH,
                currentNode: "implementation",
                iteration: 0,
                createdBy: actor,
                completionGateIds: [],
                presetSnapshotDigest: null,
                pinned: false,
              },
            },
          } as never,
        ],
      });
    } finally {
      store.close();
    }
    await catchUpProjection();
  };

  await appendTask("task_warm_0001", "Initial Warm Task");
  return { repoRoot, ledgerPath, projectionPath, appendTask };
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function listPinnedSnapshots(
  stateRoot: string,
  repoId: string,
): Array<{
  readonly snapshotId: string;
  readonly format?: string;
  readonly mode?: string;
  readonly position: ReplicationPosition;
}> {
  const repoDir = path.join(stateRoot, "replication-backups", repoId);
  if (!existsSync(repoDir)) return [];
  const results: Array<{
    readonly snapshotId: string;
    readonly format?: string;
    readonly mode?: string;
    readonly position: ReplicationPosition;
  }> = [];
  for (const entry of readdirSync(repoDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pinPath = path.join(repoDir, entry.name, "pin.json");
    if (!existsSync(pinPath)) continue;
    results.push(JSON.parse(readFileSync(pinPath, "utf8")));
  }
  return results;
}

test("snapshotWarmAction classifies cold, fresh, building, stale, and rolling-lag states", () => {
  const head: ReplicationPosition = { history: "hist-1", sequence: 25, revision: 25 };

  assert.equal(
    snapshotWarmAction({
      cached: undefined,
      currentHead: head,
      walAvailable: true,
      boundaryRevisions: 50_000,
      retentionWindowCommits: 100_000,
      warmLagRevisions: 10,
      nowMs: 5_000,
    }),
    "build_cold",
  );

  assert.equal(
    snapshotWarmAction({
      cached: makeCachedEntry({ building: true }),
      currentHead: head,
      walAvailable: true,
      boundaryRevisions: 50_000,
      retentionWindowCommits: 100_000,
      warmLagRevisions: 10,
      nowMs: 5_000,
    }),
    "skip",
  );

  assert.equal(
    snapshotWarmAction({
      cached: makeCachedEntry({ positionRevision: 20, positionSequence: 20 }),
      currentHead: head,
      walAvailable: true,
      boundaryRevisions: 50_000,
      retentionWindowCommits: 100_000,
      warmLagRevisions: 10,
      nowMs: 5_000,
    }),
    "skip",
    "fresh snapshot within revision lag budget is skipped",
  );

  assert.equal(
    snapshotWarmAction({
      cached: makeCachedEntry({ positionRevision: 15, positionSequence: 15 }),
      currentHead: head,
      walAvailable: true,
      boundaryRevisions: 50_000,
      retentionWindowCommits: 100_000,
      warmLagRevisions: 10,
      nowMs: 5_000,
    }),
    "build_rolling",
    "reusable snapshot at or above lag threshold triggers non-disruptive rolling refresh",
  );

  assert.equal(
    snapshotWarmAction({
      cached: makeCachedEntry({ positionRevision: 15, positionSequence: 15 }),
      currentHead: head,
      walAvailable: false,
      boundaryRevisions: 50_000,
      retentionWindowCommits: 100_000,
      warmLagRevisions: 10,
      nowMs: 5_000,
    }),
    "build_cold",
    "pruned WAL invalidates reuse and forces immediate cold rebuild",
  );

  assert.equal(
    snapshotWarmAction({
      cached: makeCachedEntry({ expiresAtMs: 4_000 }),
      currentHead: head,
      walAvailable: true,
      boundaryRevisions: 50_000,
      retentionWindowCommits: 100_000,
      warmLagRevisions: 10,
      nowMs: 5_000,
    }),
    "build_cold",
    "expired pin forces immediate cold rebuild",
  );
});

test("createCenterSnapshotWarmer respects enabled=false and drains cleanly on close", async () => {
  let warmStarts = 0;
  const disabledController = new AbortController();
  const disabledWarmer = createCenterSnapshotWarmer({
    enabled: false,
    initialDelayMs: 1,
    intervalMs: 10,
    warmLagRevisions: 5,
    boundaryRevisions: 100,
    retentionWindowCommits: 1000,
    snapshotPinTtlMs: 60_000,
    snapshotMaxPins: 4,
    snapshotMaxBytes: 1024 * 1024,
    signal: disabledController.signal,
    isDraining: () => false,
    listEligibleRepoIds: () => ["repo-a"],
    readReplicationHead: () => ({ history: "h1", sequence: 1, revision: 1 }),
    getCachedBackup: () => undefined,
    isWalAvailable: () => true,
    retireBackup: () => undefined,
    evictSnapshotsIfNeeded: () => undefined,
    startWarmBuild: () => {
      warmStarts += 1;
      return makeCachedEntry();
    },
  });
  disabledWarmer.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await disabledWarmer.close();
  assert.equal(warmStarts, 0, "disabled warmer must never trigger builds");
});

test(
  "center pre-warms v4 snapshot in background so first edge hits warm cache, and rolls on revision lag",
  { timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-center-warm-"));
    let center: Awaited<ReturnType<typeof listenFleetTls>> | null = null;
    t.after(async () => {
      await center?.close();
      removeTempRepository(root);
    });

    const repoId = "repo-warm-e2e";
    const seeded = await seedWarmRepo(root, repoId);
    const tls = makeSelfSignedTls(path.join(root, "tls"));
    const stateRoot = path.join(root, "center-state");
    let backupBuildCount = 0;
    const centerErrors: Array<{ readonly nodeId: string | null; readonly error: unknown }> = [];

    center = await listenFleetTls({
      stateRoot,
      key: tls.key,
      cert: tls.cert,
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      replicationSnapshotSegmentBoundaryRevisions: 50,
      replicationSnapshotWarmEnabled: true,
      replicationSnapshotWarmInitialDelayMs: 20,
      replicationSnapshotWarmIntervalMs: 50,
      replicationSnapshotWarmLagRevisions: 2,
      replicationSnapshotMaxPins: 2,
      authenticate: (nodeId, credential) => credential === `secret-${nodeId}`,
      nodeOwner: () => "owner",
      onError: (entry) => centerErrors.push(entry),
      verifyReplica: async (auth) => ({
        transportKind: "fleet-tls",
        fleetReplicaPrincipal: {
          personId: auth.nodePrincipal!.personId,
          nodeId: auth.nodePrincipal!.nodeId,
          expiresAt: Date.now() + 60_000,
        },
        oidcPrincipal: {
          personId: auth.nodePrincipal!.personId,
          issuer: "https://auth.example.test",
          subject: auth.nodePrincipal!.personId,
          accessToken: "tok",
          expiresAt: Date.now() + 60_000,
          scopes: ["repository-read"],
        },
      }),
      host: {
        status: () =>
          ({
            ok: true,
            daemonId: "center",
            version: "test",
            startedAt: "2026-12-07T00:00:00.000Z",
            repos: [{ repoId, rootDir: seeded.repoRoot, state: "attached", mode: "local" }],
          }) as never,
        replica: () => ({
          ledgerCut: () => ({ repoId, revision: 1, headDigest: `sha256:${"0".repeat(64)}` }),
          backup: async (request, signal): Promise<BaseBackupArchive> => {
            backupBuildCount += 1;
            const started = await startBaseBackup(
              {
                ledgerPath: seeded.ledgerPath,
                projectionPath: seeded.projectionPath,
                directory: request.directory,
                mode: request.mode,
                format: request.format,
                hotSetThresholdBytes: request.hotSetThresholdBytes,
              },
              signal,
            );
            return await started.complete;
          },
          kick: () => undefined,
          close: () => undefined,
        }),
        pruneReplicationLog: async () => undefined,
        run: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        awaitRuntimeSessions: async () => undefined,
        runtimeIngress: async () => {
          throw new Error("unused");
        },
        settleMaterialization: async () => undefined,
        authorize: async () => ({ outcome: "allowed" }) as never,
        readDispatchLifecycle: async () => {
          throw new Error("unused");
        },
        readNodeAutoClaimCandidates: async () => {
          throw new Error("unused");
        },
        readNodeAutoDispatchCandidates: async () => {
          throw new Error("unused");
        },
      },
    });

    // 1. Wait for background pre-warm to build and persist pin.json before any edge connects.
    await waitUntil(() => listPinnedSnapshots(stateRoot, repoId).length === 1, "initial background warm snapshot");
    assert.equal(backupBuildCount, 1, "pre-warm builds exactly one v4 snapshot");
    const [firstPin] = listPinnedSnapshots(stateRoot, repoId);
    assert.ok(firstPin);
    assert.equal(firstPin.format, "v4");
    assert.equal(firstPin.mode, "split");
    assert.equal(firstPin.position.revision, 1);

    // 2. Subsequent warmer ticks skip work while the existing warm snapshot is still fresh.
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(backupBuildCount, 1, "warmer skips rebuilding when existing warm snapshot is fresh");

    // 3. First fresh edge connects and MUST hit the warm cache immediately (0 additional cold builds).
    const syncEdgeOnce = async (nodeId: string, viewRoot: string) => {
      const controller = new AbortController();
      let appliedPos: ReplicationPosition | null = null;
      await runFleetReplicaStream({
        hostname: "127.0.0.1",
        port: center.port,
        ca: tls.ca,
        servername: "localhost",
        nodeId,
        credential: `secret-${nodeId}`,
        readAccessToken: async () => `device-token-${nodeId}`,
        repoId,
        viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
        signal: controller.signal,
        onApplied: (pos) => {
          appliedPos = pos;
          controller.abort(new Error("synced"));
        },
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) throw error;
      });
      assert.ok(appliedPos, `edge ${nodeId} must complete sync`);
      return appliedPos!;
    };

    const viewRoot1 = path.join(root, "edge1-views");
    await syncEdgeOnce("edge-warm-1", viewRoot1);
    assert.equal(backupBuildCount, 1, "first edge hits pre-warmed cache with zero cold build");
    const gen1 = readReplicaGeneration(path.join(viewRoot1, "repos", repoId, "views", "edge-warm-1"));
    assert.ok(gen1);
    assert.equal(gen1.metadata.schema, "fleet-basebackup/v4");

    // 4. Advance Center head by 2 revisions (>= warmLagRevisions=2) -> warmer rolls a fresh snapshot.
    await seeded.appendTask("task_warm_0002", "Warm Advance 2");
    await seeded.appendTask("task_warm_0003", "Warm Advance 3");

    await waitUntil(() => {
      const pins = listPinnedSnapshots(stateRoot, repoId);
      return pins.some((pin) => pin.snapshotId !== firstPin.snapshotId && pin.position.revision >= 3);
    }, "rolling warm snapshot refresh after revision lag");

    assert.equal(backupBuildCount, 2, "warmer rolls exactly one new snapshot when lag reaches threshold");
    const rolledPins = listPinnedSnapshots(stateRoot, repoId);
    assert.equal(rolledPins.length, 1, "superseded idle warm snapshot is retired cleanly");
    assert.equal(rolledPins[0]!.position.revision, 3);

    // 5. A second fresh edge connects and hits the rolled warm snapshot immediately (no cold build).
    const viewRoot2 = path.join(root, "edge2-views");
    const pos2 = await syncEdgeOnce("edge-warm-2", viewRoot2);
    assert.equal(pos2.revision, 3);
    assert.equal(backupBuildCount, 2, "second edge hits rolled warm snapshot with zero cold build");
    assert.equal(centerErrors.length, 0, "no center transport errors during warm maintenance");
  },
);

test(
  "center shutdown cleanly aborts an in-flight background warm build without leaking handles or unhandled rejections",
  { timeout: 30_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-center-warm-abort-"));
    let center: Awaited<ReturnType<typeof listenFleetTls>> | null = null;
    t.after(async () => {
      await center?.close();
      removeTempRepository(root);
    });

    const repoId = "repo-warm-abort";
    const seeded = await seedWarmRepo(root, repoId);
    const tls = makeSelfSignedTls(path.join(root, "tls"));
    const stateRoot = path.join(root, "center-state");

    let buildEntered = false;
    let buildAborted = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    center = await listenFleetTls({
      stateRoot,
      key: tls.key,
      cert: tls.cert,
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      replicationSnapshotWarmEnabled: true,
      replicationSnapshotWarmInitialDelayMs: 10,
      replicationSnapshotWarmIntervalMs: 50,
      replicationSnapshotWarmLagRevisions: 10,
      authenticate: () => true,
      nodeOwner: () => "owner",
      host: {
        status: () =>
          ({
            ok: true,
            daemonId: "center",
            version: "test",
            startedAt: "2026-12-07T00:00:00.000Z",
            repos: [{ repoId, rootDir: seeded.repoRoot, state: "attached", mode: "local" }],
          }) as never,
        replica: () => ({
          ledgerCut: () => ({ repoId, revision: 1, headDigest: `sha256:${"0".repeat(64)}` }),
          backup: async (_request, signal): Promise<BaseBackupArchive> => {
            buildEntered = true;
            return await new Promise<BaseBackupArchive>((_resolve, reject) => {
              const onAbort = () => {
                buildAborted = true;
                reject(signal?.reason ?? new Error("aborted"));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          },
          kick: () => undefined,
          close: () => undefined,
        }),
        pruneReplicationLog: async () => undefined,
        run: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        awaitRuntimeSessions: async () => undefined,
        runtimeIngress: async () => {
          throw new Error("unused");
        },
        settleMaterialization: async () => undefined,
        authorize: async () => ({ outcome: "allowed" }) as never,
        readDispatchLifecycle: async () => {
          throw new Error("unused");
        },
        readNodeAutoClaimCandidates: async () => {
          throw new Error("unused");
        },
        readNodeAutoDispatchCandidates: async () => {
          throw new Error("unused");
        },
      },
    });

    await waitUntil(() => buildEntered, "background warm build to start");
    await center.close();
    assert.equal(buildAborted, true, "closing center aborts in-flight warm build");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(unhandled.length, 0, "aborted background warm build must not emit unhandledRejection");
    assert.equal(listPinnedSnapshots(stateRoot, repoId).length, 0, "aborted build leaves no pinned snapshot");
  },
);
