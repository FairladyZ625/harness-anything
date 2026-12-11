// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { OPAQUE_TEXTUAL_POLICY_ID } from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { DOC_CODEC_ID, DOC_POLICY_ID } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import {
  activateEmptyCanonicalGeneration,
  FLEET_BASEBACKUP_V4_HOTSET_VERSION,
  makeTaskProjectionReader,
  openReplicaProjection,
  openSqliteEventStore,
  promoteFromEdge,
  startBaseBackup,
  type BaseBackupArchive,
  type ReplicationPosition,
} from "@harness-anything/storage";
import {
  readReplicaGeneration,
  replicaObjectRoots,
  type ReplicaGeneration,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center-listener.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { replicaObjectFilePath, replicaObjectRoot } from "../src/daemon-host/fleet/blob-fetch.ts";
import {
  healMissingReplicaDocumentHeadBlobs,
  inspectMissingReplicaDocumentHeadBlobs,
} from "../src/daemon-host/fleet/replica-document-heal.ts";
import { parseSnapshotPinRecord } from "../src/daemon-host/fleet/snapshot-segments.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeSelfSignedTls(dir: string) {
  mkdirSync(dir, { recursive: true });
  const key = path.join(dir, "server.key");
  const cert = path.join(dir, "server.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(key), cert: readFileSync(cert), ca: readFileSync(cert) };
}

/**
 * Anti-regression contract gate: every live `document_head` file row on a synced Edge replica
 * MUST have its CAS blob present and SHA-256 verified under `objects/sha256/<p0..1>/<p2..>`.
 */
function assertReplicaDocumentHeadCasComplete(generation: ReplicaGeneration): number {
  const objectRoot = replicaObjectRoot(generation);
  const ledger = new DatabaseSync(generation.ledgerPath, { readOnly: true });
  try {
    const rows = ledger
      .prepare(
        "SELECT path, sha256, size FROM document_head WHERE node_kind = 'file' AND sha256 IS NOT NULL ORDER BY path",
      )
      .all() as Array<{ readonly path: string; readonly sha256: string; readonly size: number }>;
    const missing: string[] = [];
    for (const row of rows) {
      const file = replicaObjectFilePath(objectRoot, row.sha256);
      if (!existsSync(file)) {
        missing.push(`${row.path} (sha256=${row.sha256})`);
        continue;
      }
      const bytes = readFileSync(file);
      assert.equal(bytes.byteLength, Number(row.size), `size mismatch for ${row.path} (${row.sha256})`);
      assert.equal(sha256(bytes), row.sha256, `digest mismatch for ${row.path} (${row.sha256})`);
    }
    assert.equal(
      missing.length,
      0,
      `Edge replica CAS is missing ${missing.length} document_head blob(s): ${missing.join(", ")}`,
    );
    return rows.length;
  } finally {
    ledger.close();
  }
}

test(
  "v4 basebackup after center-promote-from-edge delivers all live document_head dispatch JSON blobs to Edge CAS",
  { timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-v4-dochead-cas-"));
    const opened: { center?: Awaited<ReturnType<typeof listenFleetTls>> } = {};
    // Close the listener before deleting the tree. A separate after hook can run while the
    // TLS server and its sqlite handles are still open, and Windows then refuses the remove.
    t.after(async () => {
      await opened.center?.close();
      removeTempRepository(root);
    });

    const repoId = "repo-dochead-cas";
    const actor = { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "neon" } };
    const taskRecord = (taskId: string, status: "planned" | "active" | "done", title = `Task ${taskId}`) => ({
      schema: "task/v2" as const,
      taskId,
      title,
      taskClass: "standard" as const,
      status,
      graph: REPLAY_TASK_GRAPH,
      currentNode: "implementation",
      iteration: 0,
      createdBy: actor,
      completionGateIds: [],
      presetSnapshotDigest: null,
      pinned: false,
    });

    // 1. Seed an initial generation-3 edge replica and promote it to Center via promoteFromEdge.
    const seedReplicaRoot = path.join(root, "seed-replica");
    mkdirSync(seedReplicaRoot, { recursive: true });
    activateEmptyCanonicalGeneration({ rootInput: seedReplicaRoot, repoId });
    const seedLedgerPath = path.join(seedReplicaRoot, ".harness", "store", "generations", "3", "ledger.sqlite");
    const seedStore = openSqliteEventStore({ repoId, databasePath: seedLedgerPath, generation: 3 });
    let promotedReplicaPos: ReplicationPosition;
    try {
      seedStore.appendCommand({
        fence: { repoId, holder: "old-center", epoch: 1 },
        intent: { opId: "op_seed_1", intentDigest: `sha256:${sha256("op_seed_1")}`, summary: "seed task" },
        events: [
          {
            schema: "task-event/v1",
            eventId: "ev_seed_1",
            opId: "op_seed_1",
            taskId: "task_before_promote",
            type: "task_created",
            occurredAt: "2026-12-07T13:52:00.000Z",
            actor,
            source: "local",
            workspaceRevision: 1,
            payload: { task: taskRecord("task_before_promote", "planned") },
          } as never,
        ],
      });
      promotedReplicaPos = seedStore.replicationPosition();
    } finally {
      seedStore.close();
    }

    const centerRepoRoot = path.join(root, "center-repo");
    mkdirSync(centerRepoRoot, { recursive: true });
    activateEmptyCanonicalGeneration({ rootInput: centerRepoRoot, repoId });
    const promotion = await promoteFromEdge({
      rootInput: centerRepoRoot,
      repoId,
      replicaDatabasePath: seedLedgerPath,
      replicaGeneration: 3,
      replicaPosition: promotedReplicaPos,
      stateRoot: path.join(root, "promote-state"),
      forceNewEpoch: true,
      confirmPossibleTailLoss: true,
    });

    // 2. After promoteFromEdge, write a completed task with artifacts/dispatches/*.json (exact lab-next shape).
    const centerLedgerPath = path.join(centerRepoRoot, ".harness", "store", "generations", "3", "ledger.sqlite");
    const centerProjectionPath = path.join(centerRepoRoot, ".harness", "cache", "task.sqlite");
    const taskId = "task_15d4069f390b74bc73160e6383";
    const taskPackage = `tasks/${taskId}-deploy-1`;
    const planPath = `${taskPackage}/task_plan.md`;
    const dispatchPath = `${taskPackage}/artifacts/dispatches/dispatch_06b3815947270090897d4f0d.json`;
    const planBody = Buffer.from("# Deploy Plan\n", "utf8");
    const dispatchBody = Buffer.from(
      JSON.stringify(
        {
          schema: "runtime-dispatch-archive/v1",
          dispatchId: "dispatch_06b3815947270090897d4f0d",
          pad: "x".repeat(2400),
        },
        null,
        2,
      ),
      "utf8",
    );
    const planSha = sha256(planBody);
    const dispatchSha = sha256(dispatchBody);
    const centerFence = { repoId, holder: `emergency-center-${process.pid}`, epoch: promotion.newEpoch };
    const centerStore = openSqliteEventStore({ repoId, databasePath: centerLedgerPath, generation: 3 });
    try {
      centerStore.appendCommand({
        fence: centerFence,
        intent: {
          opId: "op_post_2",
          intentDigest: `sha256:${sha256("op_post_2")}`,
          summary: "create post-promote task",
        },
        events: [
          {
            schema: "task-event/v1",
            eventId: "ev_post_2",
            opId: "op_post_2",
            taskId,
            type: "task_created",
            occurredAt: "2026-12-07T17:10:00.000Z",
            actor,
            source: "local",
            workspaceRevision: 2,
            payload: { task: taskRecord(taskId, "active", "deploy 1") },
          } as never,
        ],
      });
      centerStore.appendCommand({
        fence: centerFence,
        intent: { opId: "op_post_3", intentDigest: `sha256:${sha256("op_post_3")}`, summary: "write dispatch json" },
        events: [
          {
            schema: "doc-event/v1",
            eventId: "ev_post_3",
            opId: "op_post_3",
            type: "documents_written",
            occurredAt: "2026-12-07T17:12:00.000Z",
            actor,
            source: "local",
            workspaceRevision: 3,
            payload: {
              executionId: "exe_1",
              baseLedgerSha: { repoId, revision: 2, headDigest: `sha256:${"0".repeat(64)}` },
              changes: [
                {
                  path: planPath,
                  baseBlobSha256: null,
                  policyId: DOC_POLICY_ID,
                  candidate: { sha256: planSha, size: planBody.length, mediaType: "text/markdown" },
                  regionProofs: [
                    {
                      regionId: "heading/shared",
                      policyId: DOC_POLICY_ID,
                      codecId: DOC_CODEC_ID,
                      baseSha256: sha256(""),
                      candidateSha256: planSha,
                      insertBytes: planBody.length,
                    },
                  ],
                },
                {
                  path: dispatchPath,
                  baseBlobSha256: null,
                  policyId: OPAQUE_TEXTUAL_POLICY_ID,
                  candidate: { sha256: dispatchSha, size: dispatchBody.length, mediaType: "text/plain" },
                  regionProofs: [],
                },
              ],
            },
          } as never,
        ],
        blobs: [
          { sha256: planSha, size: planBody.length, mediaType: "text/markdown", body: planBody },
          { sha256: dispatchSha, size: dispatchBody.length, mediaType: "text/plain", body: dispatchBody },
        ],
      });
      centerStore.appendCommand({
        fence: centerFence,
        intent: { opId: "op_post_4", intentDigest: `sha256:${sha256("op_post_4")}`, summary: "complete task" },
        events: [
          {
            schema: "task-event/v1",
            eventId: "ev_post_4",
            opId: "op_post_4",
            taskId,
            type: "task_completed",
            occurredAt: "2026-12-07T17:15:00.000Z",
            actor,
            source: "local",
            workspaceRevision: 4,
            payload: {
              task: taskRecord(taskId, "done", "deploy 1"),
              externalResolution: {
                commitSha: "4025eff46f9ed63abcd28f35a8e0a637e7b97cc7",
                rationale: "completed deploy",
                factRef: "fact/F-11111111",
              },
              documentClaims: [],
            },
          } as never,
        ],
      });
    } finally {
      centerStore.close();
    }

    const centerProj = openReplicaProjection({
      repoId,
      rootDir: centerRepoRoot,
      ledgerPath: centerLedgerPath,
      projectionPath: centerProjectionPath,
      generation: 3,
    });
    try {
      await centerProj.projection.catchUpAsync!();
    } finally {
      centerProj.close();
    }

    // 3. Fresh Edge joins via real TLS fleet-basebackup/v4.
    const tls = makeSelfSignedTls(path.join(root, "tls"));
    const center = (opened.center = await listenFleetTls({
      stateRoot: path.join(root, "center-state"),
      key: tls.key,
      cert: tls.cert,
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      authenticate: (_nodeId, credential) => credential === "secret-edge",
      nodeOwner: () => "owner",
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
            startedAt: "2026-12-08T00:00:00.000Z",
            repos: [{ repoId, rootDir: centerRepoRoot, state: "attached", mode: "local" }],
          }) as never,
        replica: () => ({
          ledgerCut: () => ({ repoId, revision: 4, headDigest: `sha256:${"0".repeat(64)}` }),
          backup: async (request, signal): Promise<BaseBackupArchive> => {
            const started = await startBaseBackup(
              {
                ledgerPath: centerLedgerPath,
                projectionPath: centerProjectionPath,
                directory: request.directory,
                mode: request.mode,
                format: request.format,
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
    }));
    const edgeViewRoot = path.join(root, "edge-views");
    const edgeWorkspaceRoot = path.join(root, "edge-workspace");
    mkdirSync(path.join(edgeWorkspaceRoot, ".harness"), { recursive: true });
    writeFileSync(
      path.join(edgeWorkspaceRoot, ".harness", "settings.local.json"),
      JSON.stringify({ schema: "settings-local/v1", locale: "en-US", nodeTaskMaterializationPolicy: "include_done" }),
    );
    const controller = new AbortController();
    await runFleetReplicaStream({
      hostname: "127.0.0.1",
      port: center.port,
      ca: tls.ca,
      servername: "localhost",
      nodeId: "edge-fresh",
      credential: "secret-edge",
      readAccessToken: async () => "tok",
      repoId,
      viewRoot: edgeViewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onApplied: () => controller.abort(new Error("synced")),
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) throw error;
    });

    const viewDir = path.join(edgeViewRoot, "repos", repoId, "views", "edge-fresh");
    const gen = readReplicaGeneration(viewDir);
    assert.ok(gen, "edge generation must be installed");

    // Invariant check: ALL live document_head blobs exist and verify in Edge CAS.
    const checkedCount = assertReplicaDocumentHeadCasComplete(gen);
    assert.ok(checkedCount >= 2);

    // GUI/CLI projection read must NOT throw content_blob_missing!
    const reader = makeTaskProjectionReader({
      rootDir: gen.rootDir,
      projectionPath: gen.projectionPath,
      contentObjectRoots: replicaObjectRoots(gen),
    });
    try {
      const readDoc = reader.withSession((projection) => projection.readDocument(dispatchPath).document);
      assert.ok(readDoc, "dispatch JSON document must hydrate cleanly");
      assert.equal(readDoc.blobSha256, dispatchSha);
      assert.equal(readDoc.body, dispatchBody.toString("utf8"));
    } finally {
      reader.close();
    }

    // Edge sync materialization (include_done) must NOT throw replica_corrupt!
    const materialized = applyFleetMirrorCut(edgeViewRoot, repoId, edgeWorkspaceRoot, "pull", { viewId: "edge-fresh" });
    assert.equal(materialized.outcome, "applied");
    assert.equal(
      readFileSync(path.join(edgeWorkspaceRoot, "harness", ...dispatchPath.split("/")), "utf8"),
      dispatchBody.toString("utf8"),
    );

    // Positive control for anti-regression gate: deleting one dispatch blob causes immediate explicit failure.
    unlinkSync(replicaObjectFilePath(replicaObjectRoot(gen), dispatchSha));
    assert.throws(
      () => assertReplicaDocumentHeadCasComplete(gen),
      (error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        assert.ok(msg.includes(dispatchPath), `expected missing path in error, got: ${msg}`);
        assert.ok(msg.includes(dispatchSha), `expected missing sha256 in error, got: ${msg}`);
        return true;
      },
    );

    // 4. Verify damaged Edge fails closed BEFORE self-heal, then self-heals via fleet.blob.get/v1!
    const brokenReader = makeTaskProjectionReader({
      rootDir: gen.rootDir,
      projectionPath: gen.projectionPath,
      contentObjectRoots: replicaObjectRoots(gen),
    });
    try {
      assert.throws(
        () => brokenReader.withSession((projection) => projection.readDocument(dispatchPath)),
        (error: unknown) => (error as { code?: string }).code === "content_blob_missing",
        "missing dispatch blob must fail closed with content_blob_missing before heal",
      );
    } finally {
      brokenReader.close();
    }
    const freshWorkspaceRoot = path.join(root, "edge-workspace-damaged");
    mkdirSync(path.join(freshWorkspaceRoot, ".harness"), { recursive: true });
    writeFileSync(
      path.join(freshWorkspaceRoot, ".harness", "settings.local.json"),
      JSON.stringify({ schema: "settings-local/v1", locale: "en-US", nodeTaskMaterializationPolicy: "include_done" }),
    );
    assert.throws(
      () => applyFleetMirrorCut(edgeViewRoot, repoId, freshWorkspaceRoot, "pull", { viewId: "edge-fresh" }),
      (error: unknown) => (error as { code?: string }).code === "replica_corrupt",
      "missing dispatch blob must fail closed with replica_corrupt before heal",
    );

    const beforeHeal = inspectMissingReplicaDocumentHeadBlobs(gen);
    assert.deepEqual(beforeHeal.missingSha256s, [dispatchSha]);

    const peerOptions = {
      hostname: "127.0.0.1",
      port: center.port,
      ca: tls.ca,
      servername: "localhost",
      nodeId: "edge-fresh",
      credential: "secret-edge",
      readAccessToken: async () => "tok",
      repoId,
      timeoutMs: 10_000,
    };
    const healed = await healMissingReplicaDocumentHeadBlobs({ viewDir, peer: peerOptions });
    assert.equal(healed.missingCount, 1);
    assert.equal(healed.fetchedCount, 1);
    assert.equal(healed.fetchedBytes, dispatchBody.length);
    assertReplicaDocumentHeadCasComplete(gen);

    // After self-heal: projection read AND mirror materialization both succeed cleanly.
    const healedReader = makeTaskProjectionReader({
      rootDir: gen.rootDir,
      projectionPath: gen.projectionPath,
      contentObjectRoots: replicaObjectRoots(gen),
    });
    try {
      const readAfterHeal = healedReader.withSession((projection) => projection.readDocument(dispatchPath).document);
      assert.ok(readAfterHeal);
      assert.equal(readAfterHeal.body, dispatchBody.toString("utf8"));
    } finally {
      healedReader.close();
    }
    const healedMat = applyFleetMirrorCut(edgeViewRoot, repoId, freshWorkspaceRoot, "pull", { viewId: "edge-fresh" });
    assert.equal(healedMat.outcome, "applied");
    assert.equal(
      readFileSync(path.join(freshWorkspaceRoot, "harness", ...dispatchPath.split("/")), "utf8"),
      dispatchBody.toString("utf8"),
    );

    // Negative control: if Center itself lacks the blob, self-heal fails closed (never swallows content_blob_missing).
    const centerBlobPath = path.join(
      centerRepoRoot,
      ".harness",
      "store",
      "generations",
      "3",
      "objects",
      "sha256",
      dispatchSha.slice(0, 2),
      dispatchSha.slice(2),
    );
    unlinkSync(replicaObjectFilePath(replicaObjectRoot(gen), dispatchSha));
    unlinkSync(centerBlobPath);
    await assert.rejects(
      () => healMissingReplicaDocumentHeadBlobs({ viewDir, peer: peerOptions }),
      (error: unknown) => (error as { code?: string }).code === "content_blob_missing",
      "self-heal must fail closed with content_blob_missing when Center itself lacks the blob",
    );
  },
);

test("stale pre-fix v4 snapshot pin without current hotSetVersion is rejected and discarded on Center boot", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-v4-stale-pin-"));
  t.after(() => removeTempRepository(root));

  const nowMs = Date.now();
  const basePin = {
    schema: "fleet-snapshot-pin/v1" as const,
    snapshotId: "snap-legacy-v4",
    repoId: "repo-pin",
    mode: "split" as const,
    format: "v4" as const,
    segmentRevision: 0,
    metadata: {
      schema: "fleet-basebackup/v4" as const,
      repoId: "repo-pin",
      readerProfile: null,
      position: { history: "hist-1", sequence: 10, revision: 10 },
      ledgerGeneration: 3,
      projectionSchema: 40,
    },
    position: { history: "hist-1", sequence: 10, revision: 10 },
    size: 16,
    sha256: sha256("dummy-v4-archive"),
    archiveFile: "base.tar.zst",
    objects: [{ sha256: sha256("dispatch"), size: 2599, tier: "cold" as const }],
    objectCount: 1,
    createdAt: new Date(nowMs - 1_000).toISOString(),
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  };

  // Pre-upgrade v4 split pin (missing hotSetVersion) MUST be rejected.
  assert.equal(parseSnapshotPinRecord(JSON.stringify(basePin), "snap-legacy-v4", "repo-pin", nowMs), null);
  assert.equal(
    parseSnapshotPinRecord(JSON.stringify({ ...basePin, hotSetVersion: 1 }), "snap-legacy-v4", "repo-pin", nowMs),
    null,
  );
  // Current hotSetVersion is accepted.
  const valid = parseSnapshotPinRecord(
    JSON.stringify({ ...basePin, hotSetVersion: FLEET_BASEBACKUP_V4_HOTSET_VERSION }),
    "snap-legacy-v4",
    "repo-pin",
    nowMs,
  );
  assert.ok(valid);
  assert.equal(valid.pin.hotSetVersion, FLEET_BASEBACKUP_V4_HOTSET_VERSION);

  // Booting listenFleetTls with a stale pre-upgrade v4 pin directory on disk immediately deletes it.
  const stateRoot = path.join(root, "center-state");
  const staleDir = path.join(stateRoot, "replication-backups", "repo-pin", "snap-legacy-v4");
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(path.join(staleDir, "base.tar.zst"), Buffer.from("0123456789abcdef"));
  writeFileSync(path.join(staleDir, "pin.json"), JSON.stringify(basePin));
  assert.equal(existsSync(staleDir), true);

  const tls = makeSelfSignedTls(path.join(root, "tls"));
  const center = await listenFleetTls({
    stateRoot,
    key: tls.key,
    cert: tls.cert,
    replicaDiskQuotaBytes: 64 * 1024 * 1024,
    authenticate: () => true,
    nodeOwner: () => "owner",
    verifyReplica: async () => ({ transportKind: "fleet-tls" }) as never,
    host: {
      status: () =>
        ({
          ok: true,
          daemonId: "center",
          version: "test",
          startedAt: "2026-12-08T00:00:00.000Z",
          repos: [],
        }) as never,
      replica: () => {
        throw new Error("unused");
      },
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
  try {
    assert.equal(existsSync(staleDir), false, "Center boot must purge stale pre-fix v4 snapshot pin directory");
  } finally {
    await center.close();
  }
});
