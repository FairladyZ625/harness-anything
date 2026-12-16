// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveHarnessLayout, runtimeDefinitionSnapshotArtifact, sha256Bytes } from "@harness-anything/kernel";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center-listener.ts";
import type { FleetCenterOptions } from "../src/daemon-host/fleet/center-types.ts";
import type { FleetDescriptor, FleetFrameV1 } from "../src/daemon-host/fleet/command-protocol.ts";
import { runFleetUploadClient } from "../src/daemon-host/fleet/peer.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition } from "./fixtures/runtime-ingress.ts";
import { fleetReplicationFixture, replicationRepoId as repoId } from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";

function listFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function readStateUploads(stateRoot: string): Record<string, Record<string, unknown>> {
  const file = path.join(stateRoot, "state.json");
  if (!existsSync(file)) return {};
  return (JSON.parse(readFileSync(file, "utf8")) as { uploads: Record<string, Record<string, unknown>> }).uploads;
}

test("Fleet center cleans both doc-sync-claims files and state.json across doc.submit, task.command, and runtime.event even when host consumer does not unlink files", async (t) => {
  let currentNowMs = Date.parse("2026-12-16T12:00:00.000Z");
  const f = await fleetReplicationFixture(t, {
    now: () => new Date(currentNowMs).toISOString(),
    replicationSnapshotWarmEnabled: false,
  });
  const testRepoId = repoId;
  const testNodeId = "edge-one";
  const claimsDir = path.join(resolveHarnessLayout(f.repo).localRoot, "doc-sync-claims");
  let nextDocOutcome: "applied" | "no_changes" | "pending" | "op_rejected" = "applied";
  let nextTaskOutcome: "applied" | "no_changes" | "pending" | "op_rejected" = "applied";
  let nextRuntimeOutcome: "applied" | "no_changes" | "pending" | "op_rejected" = "applied";

  // Seed legacy timestamp-less entries (one expired by mtime, one fresh, one active receiving).
  mkdirSync(claimsDir, { recursive: true });
  mkdirSync(f.stateRoot, { recursive: true });
  const ttlMs = daemonProtocolFleetPolicy.defaultValue.fleet.stagedUploadTtlMs;
  const legacyContent = { sha256: sha256Bytes(Buffer.from("legacy")), size: 6, mediaType: "text/plain" };
  writeFileSync(path.join(claimsDir, "legacy-expired"), "legacy");
  const expiredDate = new Date(currentNowMs - ttlMs - 60_000);
  utimesSync(path.join(claimsDir, "legacy-expired"), expiredDate, expiredDate);
  writeFileSync(path.join(claimsDir, "legacy-fresh"), "legacy");
  const freshDate = new Date(currentNowMs - 10_000);
  utimesSync(path.join(claimsDir, "legacy-fresh"), freshDate, freshDate);
  writeFileSync(
    path.join(f.stateRoot, "state.json"),
    JSON.stringify({
      uploads: {
        "legacy-expired": {
          nodeId: testNodeId,
          repoId: testRepoId,
          content: legacyContent,
          descriptor: { ref: "doc-sync-claims/legacy-expired", ...legacyContent },
        },
        "legacy-fresh": {
          nodeId: testNodeId,
          repoId: testRepoId,
          content: legacyContent,
          descriptor: { ref: "doc-sync-claims/legacy-fresh", ...legacyContent },
        },
        "active-receiving": {
          nodeId: testNodeId,
          repoId: testRepoId,
          content: legacyContent,
          descriptor: null,
        },
      },
    }),
  );

  const mockHost: FleetCenterOptions["host"] = {
    ...f.host,
    run: async (_repoId, action) => {
      // Deliberately do NOT unlink doc-sync-claims/<id> here to prove center-listener cleans files itself.
      if (action.kind === "doc-submit") {
        return { outcome: nextDocOutcome, opId: `doc-${nextDocOutcome}`, revision: 2 } as Awaited<
          ReturnType<FleetCenterOptions["host"]["run"]>
        >;
      }
      return { outcome: nextTaskOutcome, opId: `task-${nextTaskOutcome}`, revision: 2 } as Awaited<
        ReturnType<FleetCenterOptions["host"]["run"]>
      >;
    },
    runtimeIngress: async (_repoId, action) => {
      if (action.kind !== "event") return { outcome: "applied", opId: "arch", revision: 2 };
      return {
        outcome: nextRuntimeOutcome,
        opId: action.opId,
        revision: 2,
        event:
          nextRuntimeOutcome === "no_changes"
            ? null
            : { schema: "agent-runtime-event/v1", type: action.type, opId: action.opId },
      };
    },
  };

  const center = await listenFleetTls({
    host: mockHost,
    stateRoot: f.stateRoot,
    key: f.key,
    cert: f.cert,
    now: () => new Date(currentNowMs).toISOString(),
    authenticate: async (nodeId, credential) => nodeId === testNodeId && credential === "secret-edge-one",
    nodeOwner: f.owners.nodeOwner,
    verifyHuman: f.owners.verifyHuman,
    replicationSnapshotWarmEnabled: false,
  });
  try {
    // Startup sweep must self-heal expired legacy entry while keeping fresh legacy + active receiving entries.
    assert.equal(
      existsSync(path.join(claimsDir, "legacy-expired")),
      false,
      "expired legacy claim file must be removed on startup",
    );
    assert.equal(existsSync(path.join(claimsDir, "legacy-fresh")), true, "fresh legacy claim file must remain");
    const afterBoot = readStateUploads(f.stateRoot);
    assert.equal(
      Object.hasOwn(afterBoot, "legacy-expired"),
      false,
      "expired legacy metadata must be removed on startup",
    );
    assert.equal(Object.hasOwn(afterBoot, "legacy-fresh"), true, "fresh legacy metadata must remain");
    assert.equal(Object.hasOwn(afterBoot, "active-receiving"), true, "active receiving upload must remain");

    const peer = await rawPeer(f.track, center.port, f.cert, testNodeId, "secret-edge-one");
    const meta = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "m1", repoId: testRepoId });
    assert.equal(meta.schema, "fleet.repo.metadata.result/v1", JSON.stringify(meta));
    if (meta.schema !== "fleet.repo.metadata.result/v1") throw new Error("metadata expected");

    const upload = async (label: string, body: string): Promise<{ uploadId: string; descriptor: FleetDescriptor }> => {
      const [descriptor] = await runFleetUploadClient({
        port: center.port,
        ca: f.cert,
        nodeId: testNodeId,
        credential: "secret-edge-one",
        repoId: testRepoId,
        readAccessToken: f.owners.readAccessToken(testNodeId),
        changes: [{ path: `context/${label}.md`, body, mediaType: "text/markdown" }],
        operationIds: [`op-${label}`],
      });
      const uploadId = path.basename(descriptor!.ref);
      const uploads = readStateUploads(f.stateRoot);
      assert.equal(typeof uploads[uploadId]?.stagedAt, "string", `finish must persist stagedAt for ${label}`);
      assert.equal(
        existsSync(path.join(claimsDir, uploadId)),
        true,
        `staged file must exist before consume for ${label}`,
      );
      return { uploadId, descriptor: descriptor! };
    };

    // 1. fleet.doc.submit/v1 across applied, no_changes, pending: must delete BOTH physical file and state.uploads!
    for (const outcome of ["applied", "no_changes", "pending"] as const) {
      nextDocOutcome = outcome;
      const { uploadId, descriptor } = await upload(`doc-${outcome}`, `# doc ${outcome}\n`);
      const res = await peer.request({
        schema: "fleet.doc.submit/v1",
        messageId: `doc-${outcome}`,
        opId: `op-doc-${outcome}`,
        repoId: testRepoId,
        executionId: null,
        writerEpoch: meta.writerEpoch,
        baseLedgerSha: meta.baseLedgerSha,
        changes: [
          {
            path: `context/doc-${outcome}.md`,
            baseBlobSha256: null,
            policyId: "markdown-body-replaceable/v1",
            candidate: descriptor,
          },
        ],
      });
      assert.equal(res.schema, "fleet.doc.result/v1", JSON.stringify(res));
      assert.equal(
        existsSync(path.join(claimsDir, uploadId)),
        false,
        `fleet.doc.submit/v1 (${outcome}) must remove doc-sync-claims/${uploadId}`,
      );
      assert.equal(
        Object.hasOwn(readStateUploads(f.stateRoot), uploadId),
        false,
        `fleet.doc.submit/v1 (${outcome}) must remove state.uploads[${uploadId}]`,
      );
    }

    // 2. fleet.task.command/v1 with docChanges across applied, no_changes, pending:
    for (const outcome of ["applied", "no_changes", "pending"] as const) {
      nextTaskOutcome = outcome;
      const { uploadId, descriptor } = await upload(`task-${outcome}`, `# review ${outcome}\n`);
      const res = await peer.request({
        schema: "fleet.task.command/v1",
        messageId: `task-${outcome}`,
        opId: `op-task-${outcome}`,
        repoId: testRepoId,
        taskId: "task_1",
        writerEpoch: meta.writerEpoch,
        action: { kind: "task-progress-append", taskId: "task_1", text: outcome },
        docChanges: [
          {
            path: `tasks/task_1/artifacts/reports/${outcome}.md`,
            baseBlobSha256: null,
            policyId: "markdown-body-replaceable/v1",
            candidate: descriptor,
          },
        ],
        mirrorBaseCut: { revision: 1, headDigest: meta.baseLedgerSha.headDigest },
      });
      assert.equal(res.schema, "fleet.task.result/v1", JSON.stringify(res));
      assert.equal(
        existsSync(path.join(claimsDir, uploadId)),
        false,
        `fleet.task.command/v1 (${outcome}) must remove doc-sync-claims/${uploadId}`,
      );
      assert.equal(
        Object.hasOwn(readStateUploads(f.stateRoot), uploadId),
        false,
        `fleet.task.command/v1 (${outcome}) must remove state.uploads[${uploadId}]`,
      );
    }

    // 3. fleet.runtime.event/v1 with result across applied, no_changes, pending:
    for (const outcome of ["applied", "no_changes", "pending"] as const) {
      nextRuntimeOutcome = outcome;
      const { uploadId, descriptor } = await upload(
        `rt-${outcome}`,
        JSON.stringify({ schema: "agent-definition-snapshot/v1", outcome }),
      );
      const res = await peer.request({
        schema: "fleet.runtime.event/v1",
        messageId: `rt-${outcome}`,
        opId: `op-rt-${outcome}`,
        repoId: testRepoId,
        writerEpoch: meta.writerEpoch,
        eventType: "runtime_dispatch_requested",
        payload: {
          dispatchId: `dispatch_${outcome}`,
          runtimeSessionId: `runtime_${outcome}`,
          dispatchKey: `k-${outcome}`,
        },
        result: descriptor,
        dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
      });
      assert.equal(res.schema, "fleet.runtime.event.result/v1", JSON.stringify(res));
      assert.equal(
        existsSync(path.join(claimsDir, uploadId)),
        false,
        `fleet.runtime.event/v1 (${outcome}) must remove doc-sync-claims/${uploadId}`,
      );
      assert.equal(
        Object.hasOwn(readStateUploads(f.stateRoot), uploadId),
        false,
        `fleet.runtime.event/v1 (${outcome}) must remove state.uploads[${uploadId}]`,
      );
    }

    // 4. F1 regression: writer_epoch_stale across doc.submit, task.command, and runtime.event must NOT
    // delete a re-staged claim generation (and the subsequent valid-epoch write must succeed & clean up).
    nextDocOutcome = "applied";
    nextTaskOutcome = "applied";
    nextRuntimeOutcome = "applied";
    const staleEpoch = meta.writerEpoch + 1;
    const restage = async (label: string, body: string) => {
      const first = await upload(label, body);
      const second = await upload(label, body);
      assert.equal(second.uploadId, first.uploadId, `re-stage must reuse uploadId for ${label}`);
      return second;
    };

    const docRestaged = await restage("stale-doc", "# restaged doc\n");
    const staleDocRes = await peer.request({
      schema: "fleet.doc.submit/v1",
      messageId: "stale-doc-req",
      opId: "op-stale-doc",
      repoId: testRepoId,
      executionId: null,
      writerEpoch: staleEpoch,
      baseLedgerSha: meta.baseLedgerSha,
      changes: [
        {
          path: "context/stale-doc.md",
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: docRestaged.descriptor,
        },
      ],
    });
    assert.equal(staleDocRes.schema, "fleet.error/v1");
    if (staleDocRes.schema !== "fleet.error/v1") throw new Error("fleet.error expected");
    assert.equal(staleDocRes.code, "writer_epoch_stale");
    assert.equal(
      existsSync(path.join(claimsDir, docRestaged.uploadId)),
      true,
      "writer_epoch_stale doc.submit must not delete re-staged claim file",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), docRestaged.uploadId),
      true,
      "writer_epoch_stale doc.submit must not delete re-staged claim metadata",
    );
    const validDocRes = await peer.request({
      schema: "fleet.doc.submit/v1",
      messageId: "valid-doc-after-stale",
      opId: "op-stale-doc",
      repoId: testRepoId,
      executionId: null,
      writerEpoch: meta.writerEpoch,
      baseLedgerSha: meta.baseLedgerSha,
      changes: [
        {
          path: "context/stale-doc.md",
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: docRestaged.descriptor,
        },
      ],
    });
    assert.equal(validDocRes.schema, "fleet.doc.result/v1", JSON.stringify(validDocRes));
    assert.equal(existsSync(path.join(claimsDir, docRestaged.uploadId)), false);
    assert.equal(Object.hasOwn(readStateUploads(f.stateRoot), docRestaged.uploadId), false);

    const taskRestaged = await restage("stale-task", "# restaged task doc\n");
    const artifactRestaged = await restage("stale-artifact", "artifact-bytes");
    const bundleRestaged = await restage("stale-bundle", "bundle-bytes");
    const staleTaskRes = await peer.request({
      schema: "fleet.task.command/v1",
      messageId: "stale-task-req",
      opId: "op-stale-task",
      repoId: testRepoId,
      taskId: "task_1",
      writerEpoch: staleEpoch,
      action: { kind: "task-progress-append", taskId: "task_1", text: "stale" },
      artifact: artifactRestaged.descriptor,
      deliveryBundle: bundleRestaged.descriptor,
      docChanges: [
        {
          path: "tasks/task_1/artifacts/reports/stale.md",
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: taskRestaged.descriptor,
        },
      ],
      mirrorBaseCut: { revision: 1, headDigest: meta.baseLedgerSha.headDigest },
    });
    assert.equal(staleTaskRes.schema, "fleet.error/v1");
    if (staleTaskRes.schema !== "fleet.error/v1") throw new Error("fleet.error expected");
    assert.equal(staleTaskRes.code, "writer_epoch_stale");
    for (const [label, restaged] of [
      ["docChanges", taskRestaged],
      ["artifact", artifactRestaged],
      ["deliveryBundle", bundleRestaged],
    ] as const) {
      assert.equal(
        existsSync(path.join(claimsDir, restaged.uploadId)),
        true,
        `writer_epoch_stale task.command must not delete re-staged ${label} claim file`,
      );
      assert.equal(
        Object.hasOwn(readStateUploads(f.stateRoot), restaged.uploadId),
        true,
        `writer_epoch_stale task.command must not delete re-staged ${label} claim metadata`,
      );
    }
    const validTaskRes = await peer.request({
      schema: "fleet.task.command/v1",
      messageId: "valid-task-after-stale",
      opId: "op-stale-task",
      repoId: testRepoId,
      taskId: "task_1",
      writerEpoch: meta.writerEpoch,
      action: { kind: "task-progress-append", taskId: "task_1", text: "valid" },
      docChanges: [
        {
          path: "tasks/task_1/artifacts/reports/stale.md",
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: taskRestaged.descriptor,
        },
      ],
      mirrorBaseCut: { revision: 1, headDigest: meta.baseLedgerSha.headDigest },
    });
    assert.equal(validTaskRes.schema, "fleet.task.result/v1", JSON.stringify(validTaskRes));
    assert.equal(existsSync(path.join(claimsDir, taskRestaged.uploadId)), false);
    assert.equal(Object.hasOwn(readStateUploads(f.stateRoot), taskRestaged.uploadId), false);

    const rtRestaged = await restage(
      "stale-rt",
      JSON.stringify({ schema: "agent-definition-snapshot/v1", outcome: "restaged" }),
    );
    const staleRtRes = await peer.request({
      schema: "fleet.runtime.event/v1",
      messageId: "stale-rt-req",
      opId: "op-stale-rt",
      repoId: testRepoId,
      writerEpoch: staleEpoch,
      eventType: "runtime_dispatch_requested",
      payload: {
        dispatchId: "dispatch_stale",
        runtimeSessionId: "runtime_stale",
        dispatchKey: "k-stale",
      },
      result: rtRestaged.descriptor,
      dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
    });
    assert.equal(staleRtRes.schema, "fleet.error/v1");
    if (staleRtRes.schema !== "fleet.error/v1") throw new Error("fleet.error expected");
    assert.equal(staleRtRes.code, "writer_epoch_stale");
    assert.equal(
      existsSync(path.join(claimsDir, rtRestaged.uploadId)),
      true,
      "writer_epoch_stale runtime.event must not delete re-staged claim file",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), rtRestaged.uploadId),
      true,
      "writer_epoch_stale runtime.event must not delete re-staged claim metadata",
    );
    const validRtRes = await peer.request({
      schema: "fleet.runtime.event/v1",
      messageId: "valid-rt-after-stale",
      opId: "op-stale-rt",
      repoId: testRepoId,
      writerEpoch: meta.writerEpoch,
      eventType: "runtime_dispatch_requested",
      payload: {
        dispatchId: "dispatch_stale",
        runtimeSessionId: "runtime_stale",
        dispatchKey: "k-stale",
      },
      result: rtRestaged.descriptor,
      dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
    });
    assert.equal(validRtRes.schema, "fleet.runtime.event.result/v1", JSON.stringify(validRtRes));
    assert.equal(existsSync(path.join(claimsDir, rtRestaged.uploadId)), false);
    assert.equal(Object.hasOwn(readStateUploads(f.stateRoot), rtRestaged.uploadId), false);

    // Abandoned writer_epoch_stale upload (never retried) stays alive within TTL and expires cleanly past TTL.
    const staleAbandoned = await upload("stale-abandoned", "# abandoned after stale epoch\n");
    const staleAbandonedRes = await peer.request({
      schema: "fleet.doc.submit/v1",
      messageId: "stale-abandoned-req",
      opId: "op-stale-abandoned",
      repoId: testRepoId,
      executionId: null,
      writerEpoch: staleEpoch,
      baseLedgerSha: meta.baseLedgerSha,
      changes: [
        {
          path: "context/stale-abandoned.md",
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: staleAbandoned.descriptor,
        },
      ],
    });
    assert.equal(staleAbandonedRes.schema, "fleet.error/v1");
    assert.equal(existsSync(path.join(claimsDir, staleAbandoned.uploadId)), true);
    assert.equal(Object.hasOwn(readStateUploads(f.stateRoot), staleAbandoned.uploadId), true);

    // 5. Negative control: rejected command leaves upload owned within TTL, then expires after TTL on next sweep.
    nextDocOutcome = "op_rejected";
    const rejected = await upload("rejected-ttl", "# rejected body\n");
    const rejectedRes = await peer.request({
      schema: "fleet.doc.submit/v1",
      messageId: "doc-rejected",
      opId: "op-doc-rejected",
      repoId: testRepoId,
      executionId: null,
      writerEpoch: meta.writerEpoch,
      baseLedgerSha: meta.baseLedgerSha,
      changes: [
        {
          path: "context/rejected-ttl.md",
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: rejected.descriptor,
        },
      ],
    });
    assert.equal(rejectedRes.schema, "fleet.doc.result/v1");
    assert.equal(existsSync(path.join(claimsDir, rejected.uploadId)), true, "unconsumed upload stays valid within TTL");
    assert.equal(Object.hasOwn(readStateUploads(f.stateRoot), rejected.uploadId), true);

    // Advance clock past TTL; next upload.begin triggers reclaimConsumedClaims and reaps expired rejected, stale-abandoned, and legacy-fresh.
    currentNowMs += ttlMs + 60_000;
    const triggerBody = "trigger";
    const triggerReady = await peer.request({
      schema: "fleet.upload.begin/v1",
      messageId: "trigger-sweep",
      opId: "op-trigger-sweep",
      repoId: testRepoId,
      content: { sha256: sha256Bytes(Buffer.from(triggerBody)), size: triggerBody.length, mediaType: "text/plain" },
    });
    assert.equal(triggerReady.schema, "fleet.upload.ready/v1", JSON.stringify(triggerReady));
    assert.equal(
      existsSync(path.join(claimsDir, staleAbandoned.uploadId)),
      false,
      "abandoned stale-epoch claim file must be reaped after TTL",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), staleAbandoned.uploadId),
      false,
      "abandoned stale-epoch metadata must be reaped after TTL",
    );
    assert.equal(
      existsSync(path.join(claimsDir, rejected.uploadId)),
      false,
      "expired rejected claim file must be reaped",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), rejected.uploadId),
      false,
      "expired rejected metadata must be reaped",
    );
    assert.equal(
      existsSync(path.join(claimsDir, "legacy-fresh")),
      false,
      "legacy-fresh claim file must be reaped after TTL",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), "legacy-fresh"),
      false,
      "legacy-fresh metadata must be reaped after TTL",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), "active-receiving"),
      true,
      "active receiving upload must NOT be reaped",
    );
  } finally {
    await center.close();
  }
});

test(
  "Pure Center PostgreSQL (materialize: false) removes both doc-sync-claims files and state.json uploads on applied consumption and expires abandoned rejected uploads",
  { timeout: 120_000 },
  async (t) => {
    const pg = await pgRuntimeFixture();
    let currentNowMs = Date.parse("2026-12-16T18:00:00.000Z");
    const f = await fleetReplicationFixture(t, {
      now: () => new Date(currentNowMs).toISOString(),
      storage: {
        backend: "postgres",
        connectionString: pg.connectionString,
        authorityConnectionString: pg.managementConnectionString,
        materialize: false,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-owner", "person-local"], policyEpoch: 1 },
      },
      replicationSnapshotWarmEnabled: false,
    });
    t.after(async () => {
      await pg.pool.end();
      await pg.close();
    });

    const center = await f.openCenter();
    const nodeId = "edge-one";
    const credential = "secret-edge-one";
    const peer = await rawPeer(f.track, center.port, f.cert, nodeId, credential);
    const claimsDir = path.join(resolveHarnessLayout(f.repo).localRoot, "doc-sync-claims");
    const metadata = async () => {
      const m = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "meta", repoId });
      assert.equal(m.schema, "fleet.repo.metadata.result/v1");
      if (m.schema !== "fleet.repo.metadata.result/v1") throw new Error("metadata expected");
      return m;
    };
    const { writerEpoch } = await metadata();
    const upload = async (
      logicalPath: string,
      body: string,
      mediaType: string,
      opId?: string,
    ): Promise<FleetDescriptor> =>
      (
        await runFleetUploadClient({
          port: center.port,
          ca: f.cert,
          nodeId,
          credential,
          repoId,
          readAccessToken: f.owners.readAccessToken(nodeId),
          changes: [{ path: logicalPath, body, mediaType }],
          ...(opId ? { operationIds: [opId] } : {}),
        })
      )[0]!;

    const taskId = "task_00000000000000000000000001";
    const created = await peer.request({
      schema: "fleet.task.command/v1",
      messageId: "create-1",
      opId: "create-1",
      repoId,
      taskId,
      writerEpoch,
      action: {
        kind: "task-create",
        taskId,
        presetId: "docs-task",
        title: "PG Cleanup",
        plan: realizedTaskPlan("PG Cleanup"),
      },
      docChanges: null,
      mirrorBaseCut: null,
    });
    assert.equal(created.schema, "fleet.task.result/v1");
    if (created.schema !== "fleet.task.result/v1") throw new Error("task result expected");
    assert.equal(created.outcome, "applied");
    const packagePath = String(created.receipt.packagePath).replace(/^harness\//u, "");

    const started = await peer.request({
      schema: "fleet.task.command/v1",
      messageId: "start-1",
      opId: "start-1",
      repoId,
      taskId,
      writerEpoch,
      action: { kind: "task-start", taskId, executionId: "exe-pg-1" },
      docChanges: null,
      mirrorBaseCut: null,
    });
    assert.equal(started.schema, "fleet.task.result/v1");
    if (started.schema !== "fleet.task.result/v1") throw new Error("task result expected");
    assert.equal(started.outcome, "applied");
    const executionId = String(started.receipt.executionId);

    // 1. fleet.doc.submit/v1 with rejected retry control + applied cleanup
    const notePath = `${packagePath}/artifacts/note.md`;
    const noteCandidate = await upload(notePath, "# PG Note\n", "text/markdown");
    const docSubmitFrame: FleetFrameV1 = {
      schema: "fleet.doc.submit/v1",
      messageId: "doc-deny",
      opId: "doc-deny",
      repoId,
      taskId,
      executionId: null,
      writerEpoch,
      baseLedgerSha: (await metadata()).baseLedgerSha,
      changes: [
        { path: notePath, baseBlobSha256: null, policyId: "markdown-body-replaceable/v1", candidate: noteCandidate },
      ],
    };
    f.owners.keycloak.revoke("person-owner", repoId, ["repository-read"]);
    const deniedDoc = await peer.request(docSubmitFrame);
    assert.equal(deniedDoc.schema, "fleet.error/v1");
    f.owners.keycloak.permit("person-owner", repoId, ["repository-read"]);
    // Retrying with the same unconsumed candidate within TTL must still succeed.
    const appliedDoc = await peer.request({ ...docSubmitFrame, messageId: "doc-apply", opId: "doc-apply" });
    assert.equal(appliedDoc.schema, "fleet.doc.result/v1");
    if (appliedDoc.schema !== "fleet.doc.result/v1") throw new Error("doc result expected");
    assert.equal(appliedDoc.outcome, "applied");
    assert.deepEqual(listFiles(claimsDir), [], "PG fleet.doc.submit/v1 must leave 0 files in doc-sync-claims/");
    assert.deepEqual(
      Object.keys(readStateUploads(f.stateRoot)),
      [],
      "PG fleet.doc.submit/v1 must leave 0 uploads in state.json",
    );

    // 2. fleet.task.command/v1 with docChanges (applied)
    const reportPath = `${packagePath}/artifacts/reports/review-pg.md`;
    const reportCandidate = await upload(reportPath, "# Review Report\n\nAll good.\n", "text/markdown");
    const metaBeforeCmd = await metadata();
    const cmdRes = await peer.request({
      schema: "fleet.task.command/v1",
      messageId: "prog-1",
      opId: "prog-1",
      repoId,
      taskId,
      writerEpoch,
      action: { kind: "task-progress-append", taskId, text: "progress with carried doc" },
      docChanges: [
        {
          path: reportPath,
          baseBlobSha256: null,
          policyId: "markdown-body-replaceable/v1",
          candidate: reportCandidate,
        },
      ],
      mirrorBaseCut: {
        revision: metaBeforeCmd.baseLedgerSha.revision ?? 0,
        headDigest: metaBeforeCmd.baseLedgerSha.headDigest,
      },
    });
    assert.equal(cmdRes.schema, "fleet.task.result/v1");
    if (cmdRes.schema !== "fleet.task.result/v1") throw new Error("task result expected");
    assert.equal(cmdRes.outcome, "applied");
    assert.deepEqual(listFiles(claimsDir), [], "PG fleet.task.command/v1 must leave 0 files in doc-sync-claims/");
    assert.deepEqual(
      Object.keys(readStateUploads(f.stateRoot)),
      [],
      "PG fleet.task.command/v1 must leave 0 uploads in state.json",
    );

    // 3. fleet.runtime.event/v1 (agent-definition-snapshot/v1, applied)
    const dispatchKey = "pg-cleanup-dispatch-1";
    const identity = runtimeDispatchIdentity(repoId, dispatchKey);
    const snapshot = { ...definition, instanceId: "worker-pg-1" };
    const artifact = runtimeDefinitionSnapshotArtifact(snapshot);
    const runtimeCandidate = await upload("definition.txt", artifact.body, "text/plain; charset=utf-8", "op-rt-1");
    const scope = { taskId, executionId, role: "implementer" };
    const rtRes = await peer.request({
      schema: "fleet.runtime.event/v1",
      messageId: "rt-1",
      opId: "op-rt-1",
      repoId,
      writerEpoch,
      eventType: "runtime_dispatch_requested",
      result: runtimeCandidate,
      payload: {
        ...identity,
        ...scope,
        dispatchKey,
        instanceId: snapshot.instanceId,
        installationId: snapshot.installationId,
        kindId: snapshot.kindId,
        definitionSnapshotRef: artifact.ref,
        definitionSnapshot: snapshot,
      },
      dispatchContext: { ...scope, launchGeneration: 1 },
    });
    assert.equal(rtRes.schema, "fleet.runtime.event.result/v1", JSON.stringify(rtRes));
    assert.deepEqual(listFiles(claimsDir), [], "PG fleet.runtime.event/v1 must leave 0 files in doc-sync-claims/");
    assert.deepEqual(
      Object.keys(readStateUploads(f.stateRoot)),
      [],
      "PG fleet.runtime.event/v1 must leave 0 uploads in state.json",
    );

    // 4. Rejected fleet.runtime.event/v1 (wrong lease) stays within TTL, then expires cleanly after TTL
    const wrongKey = "pg-cleanup-wrong-lease";
    const wrongCandidate = await upload("definition.txt", artifact.body, "text/plain; charset=utf-8", "op-rt-wrong");
    const wrongUploadId = path.basename(wrongCandidate.ref);
    const wrongRes = await peer.request({
      schema: "fleet.runtime.event/v1",
      messageId: "rt-wrong",
      opId: "op-rt-wrong",
      repoId,
      writerEpoch,
      eventType: "runtime_dispatch_requested",
      result: wrongCandidate,
      payload: {
        ...runtimeDispatchIdentity(repoId, wrongKey),
        ...scope,
        dispatchKey: wrongKey,
        executionId: "other-execution",
        instanceId: snapshot.instanceId,
        installationId: snapshot.installationId,
        kindId: snapshot.kindId,
        definitionSnapshotRef: artifact.ref,
        definitionSnapshot: snapshot,
      },
      dispatchContext: { ...scope, executionId: "other-execution", launchGeneration: 1 },
    });
    assert.equal(wrongRes.schema, "fleet.error/v1");
    assert.equal(existsSync(path.join(claimsDir, wrongUploadId)), true, "rejected upload remains within TTL");
    assert.equal(Object.hasOwn(readStateUploads(f.stateRoot), wrongUploadId), true);

    const ttlMs = daemonProtocolFleetPolicy.defaultValue.fleet.stagedUploadTtlMs;
    currentNowMs += ttlMs + 60_000;
    const freshBody = "after-ttl";
    const sweepBegin = await peer.request({
      schema: "fleet.upload.begin/v1",
      messageId: "pg-sweep",
      opId: "op-pg-sweep",
      repoId,
      content: { sha256: sha256Bytes(Buffer.from(freshBody)), size: freshBody.length, mediaType: "text/plain" },
    });
    assert.equal(sweepBegin.schema, "fleet.upload.ready/v1");
    assert.equal(
      existsSync(path.join(claimsDir, wrongUploadId)),
      false,
      "expired rejected PG upload file must be reaped",
    );
    assert.equal(
      Object.hasOwn(readStateUploads(f.stateRoot), wrongUploadId),
      false,
      "expired rejected PG upload metadata must be reaped",
    );
  },
);
