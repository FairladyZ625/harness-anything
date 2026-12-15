// Consolidated fleet-basebackup/v4 test case bodies from tools/old-data-copy-evidence.test.mjs (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeDaemonRegistryRepo } from "../../packages/kernel/src/daemon/registry.ts";
import {
  RAW_ARTIFACT_MEDIA_TYPE,
  RAW_ARTIFACT_POLICY_ID,
} from "../../packages/kernel/src/domain/artifact-text-classification.ts";
import { DOC_CODEC_ID, DOC_POLICY_ID } from "../../packages/kernel/src/domain/doc-sync.contract.ts";
import { REPLAY_TASK_GRAPH } from "../../packages/kernel/src/domain/task-graph.ts";
import { judgeOldDataCopyReceipt } from "../../packages/daemon/src/daemon-host/submit-old-data-copy.ts";
import {
  fleetEdgeConfigPath,
  writeFleetEdgeConfig,
} from "../../packages/daemon/src/daemon-host/client/fleet-edge-config.ts";
import { makeTaskProjection } from "../../packages/storage/src/projection/rebuildable-task-projection-factory.ts";
import { openSqliteEventStore } from "../../packages/storage/src/store/sqlite-event-store.ts";
import { makeSqliteTaskEventStore } from "../../packages/storage/src/store/sqlite-task-event-store.ts";
import {
  copyRepoId,
  copyTree,
  resolveSourceDataRoot,
  snapshotRepository,
  synthesizeReplicaActivationCertificate,
} from "../old-data-copy-evidence.mjs";

export function createOldDataCopyV4Cases({ createSourceFixture, runCommand, repoRoot, script }) {
  let case17;
  let case18;
  let case19;
  function sha256Hex(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  }

  async function createRemoteEdgeScaffold(
    parent,
    { repoId = "canonical", nodeId = "node-edge-v4", genId = "gen-v4-1" } = {},
  ) {
    const edgeRoot = path.join(parent, "edge");
    const edgeUser = path.join(parent, "edge-user");
    const edgeHarness = path.join(edgeRoot, "harness");
    const edgeLocal = path.join(edgeRoot, ".harness");
    const viewRoot = path.join(parent, "edge-view");
    const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
    const replicaHarness = path.join(viewDir, "generations", genId, ".harness");

    mkdirSync(edgeHarness, { recursive: true });
    mkdirSync(edgeLocal, { recursive: true });
    writeFileSync(
      path.join(edgeHarness, "harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
      "utf8",
    );
    writeDaemonRegistryRepo({
      userRoot: edgeUser,
      canonicalRoot: edgeRoot,
      repoId,
      mode: "remote-edge",
      authoredBranch: "main",
      createConvenienceLinks: false,
    });
    writeFleetEdgeConfig(edgeUser, repoId, {
      repoId,
      host: "127.0.0.1",
      port: 9443,
      caPath: "ca.pem",
      nodeId,
      credential: "test-v4-credential-must-not-be-copied",
      viewRoot: "../edge-view",
      quotaBytes: 1024 * 1024 * 1024,
    });
    return { edgeRoot, edgeUser, edgeLocal, viewDir, replicaHarness, repoId, nodeId, genId };
  }

  async function createSeededHotColdSource(parent, repoId = "canonical") {
    const source = await createSourceFixture(parent);
    const taskId = "task_v4_cold_done";
    const actor = { principal: { personId: "owner" }, executor: null };
    const makeTask = (status) => ({
      schema: "task/v2",
      taskId,
      title: "V4 Cold Artifact Done Task",
      taskClass: "standard",
      status,
      graph: REPLAY_TASK_GRAPH,
      currentNode: "implementation",
      iteration: 0,
      createdBy: actor,
      completionGateIds: [],
      presetSnapshotDigest: null,
      pinned: false,
    });
    const hotPlanBytes = Buffer.from("# V4 Hot Task Plan\n\nAlways present in hot set.\n", "utf8");
    const hotPlanSha = sha256Hex(hotPlanBytes);
    const coldArtifactBytes = Buffer.alloc(70 * 1024, 0x43);
    const coldArtifactSha = sha256Hex(coldArtifactBytes);
    const coldPath = `tasks/${taskId}-v4-cold-artifact-done-task/artifacts/large-deferred.bin`;
    const hotPath = `tasks/${taskId}-v4-cold-artifact-done-task/task_plan.md`;

    const ledgerPath = path.join(source, ".harness", "store", "generations", "3", "ledger.sqlite");
    const sqlite = openSqliteEventStore({ repoId, databasePath: ledgerPath, generation: 3 });
    try {
      const fence = { repoId, holder: "v4-test-writer", epoch: 2 };
      const createdRev = sqlite.revision() + 1;
      sqlite.appendCommand({
        fence,
        intent: { opId: "op_v4_create", intentDigest: `sha256:${sha256Hex("op_v4_create")}`, summary: "create task" },
        events: [
          {
            schema: "task-event/v1",
            eventId: "ev_v4_create",
            opId: "op_v4_create",
            taskId,
            workspaceRevision: createdRev,
            type: "task_created",
            actor,
            source: "local",
            occurredAt: "2026-11-28T00:00:01.000Z",
            payload: { task: makeTask("planned") },
          },
        ],
        blobs: [],
      });
      const docRev = sqlite.revision() + 1;
      sqlite.appendCommand({
        fence,
        intent: {
          opId: "op_v4_docs",
          intentDigest: `sha256:${sha256Hex("op_v4_docs")}`,
          summary: "write hot and cold docs",
        },
        events: [
          {
            schema: "doc-event/v1",
            eventId: "ev_v4_docs",
            opId: "op_v4_docs",
            workspaceRevision: docRev,
            type: "documents_written",
            actor,
            source: "local",
            occurredAt: "2026-11-28T00:00:02.000Z",
            payload: {
              executionId: "exe_v4_1",
              baseLedgerSha: { repoId, revision: createdRev, headDigest: `sha256:${"0".repeat(64)}` },
              changes: [
                {
                  path: hotPath,
                  baseBlobSha256: null,
                  policyId: DOC_POLICY_ID,
                  candidate: { sha256: hotPlanSha, size: hotPlanBytes.byteLength, mediaType: "text/markdown" },
                  regionProofs: [
                    {
                      regionId: "heading/plan",
                      policyId: DOC_POLICY_ID,
                      codecId: DOC_CODEC_ID,
                      baseSha256: sha256Hex(""),
                      candidateSha256: hotPlanSha,
                      insertBytes: hotPlanBytes.byteLength,
                    },
                  ],
                },
                {
                  path: coldPath,
                  baseBlobSha256: null,
                  policyId: RAW_ARTIFACT_POLICY_ID,
                  candidate: {
                    sha256: coldArtifactSha,
                    size: coldArtifactBytes.byteLength,
                    mediaType: RAW_ARTIFACT_MEDIA_TYPE,
                  },
                  regionProofs: [],
                },
              ],
            },
          },
        ],
        blobs: [
          { sha256: hotPlanSha, size: hotPlanBytes.byteLength, mediaType: "text/markdown", body: hotPlanBytes },
          {
            sha256: coldArtifactSha,
            size: coldArtifactBytes.byteLength,
            mediaType: RAW_ARTIFACT_MEDIA_TYPE,
            body: coldArtifactBytes,
          },
        ],
      });
      const doneRev = sqlite.revision() + 1;
      sqlite.appendCommand({
        fence,
        intent: { opId: "op_v4_done", intentDigest: `sha256:${sha256Hex("op_v4_done")}`, summary: "archive task done" },
        events: [
          {
            schema: "task-event/v1",
            eventId: "ev_v4_done",
            opId: "op_v4_done",
            taskId,
            workspaceRevision: doneRev,
            type: "task_archived",
            actor,
            source: "local",
            occurredAt: "2026-11-28T00:00:03.000Z",
            payload: {
              task: makeTask("done"),
              mutation: { command: "archive", reason: "v4 cold test", fields: ["status"] },
              documentClaims: [],
            },
          },
        ],
        blobs: [],
      });
      const retirementRev = sqlite.revision() + 1;
      const previousHead = sqlite.headIdentity();
      assert.ok(previousHead, "archived task fixture has a ledger head before artifact retirement");
      sqlite.appendCommand({
        fence,
        intent: {
          opId: "op_v4_retire_artifact",
          intentDigest: `sha256:${sha256Hex("op_v4_retire_artifact")}`,
          summary: "retire deferred artifact",
        },
        events: [
          {
            schema: "doc-event/v1",
            eventId: "ev_v4_retire_artifact",
            opId: "op_v4_retire_artifact",
            workspaceRevision: retirementRev,
            type: "documents_written",
            actor,
            source: "local",
            occurredAt: "2026-11-28T00:00:04.000Z",
            payload: {
              executionId: null,
              baseLedgerSha: {
                repoId,
                revision: previousHead.revision,
                headDigest: previousHead.eventDigest,
              },
              changes: [
                {
                  path: coldPath,
                  baseBlobSha256: coldArtifactSha,
                  candidate: null,
                  policyId: RAW_ARTIFACT_POLICY_ID,
                  regionProofs: [],
                },
              ],
              retirementReason: "fixture leaves no live document_head reference",
            },
          },
        ],
        blobs: [],
      });
    } finally {
      sqlite.close();
    }
    const reader = makeSqliteTaskEventStore({ repoId, rootDir: source, mutable: false });
    const projection = makeTaskProjection({ rootDir: source, eventStore: reader, catchUpLimit: 32 });
    try {
      projection.rebuild();
    } finally {
      projection.close();
      await reader.drain();
    }
    return { source, headRevision: 5, hotPlanSha, coldArtifactSha };
  }

  case17 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-oldcopy-v4-failclosed-"));
    try {
      const seeded = await createSourceFixture(path.join(parent, "seeded"));
      const edge = await createRemoteEdgeScaffold(parent, { genId: "gen-failclosed" });
      await copyTree(path.join(seeded, ".harness"), edge.replicaHarness, { platform: "win32" });
      const pointerPath = path.join(edge.viewDir, "current.json");
      const writePointer = (payload) =>
        writeFileSync(pointerPath, typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");

      writePointer("{not-json");
      assert.throws(() => resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser), /is not JSON/u);

      for (const badSchema of ["fleet-basebackup/v2", "fleet-basebackup/v5", null, undefined]) {
        writePointer({
          id: edge.genId,
          metadata: {
            schema: badSchema,
            repoId: "canonical",
            position: { history: "h1", sequence: 1, revision: 1 },
            ledgerGeneration: 3,
          },
        });
        assert.throws(
          () => resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser),
          /does not name an active fleet-basebackup\/v3 or fleet-basebackup\/v4 generation/u,
        );
      }

      writePointer({
        id: edge.genId,
        metadata: {
          schema: "fleet-basebackup/v4",
          repoId: "other-repo",
          position: { history: "h1", sequence: 1, revision: 1 },
          ledgerGeneration: 3,
        },
      });
      assert.throws(
        () => resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser),
        /does not match replica view repoId/u,
      );

      writePointer({
        id: edge.genId,
        metadata: {
          schema: "fleet-basebackup/v4",
          repoId: "canonical",
          position: { history: "h1", sequence: 1, revision: 1 },
          ledgerGeneration: 2,
        },
      });
      assert.throws(
        () => resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser),
        /unsupported ledgerGeneration 2/u,
      );

      writePointer({
        id: edge.genId,
        metadata: {
          schema: "fleet-basebackup/v4",
          repoId: "canonical",
          position: { history: "h1", sequence: 1, revision: -1 },
          ledgerGeneration: 3,
        },
      });
      assert.throws(
        () => resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser),
        /invalid position\.revision/u,
      );

      // v3 backward compatibility: a v3 replica missing ledger.sqlite.activation.json still fails closed.
      const replicaLedger = path.join(edge.replicaHarness, "store", "generations", "3", "ledger.sqlite");
      rmSync(`${replicaLedger}.activation.json`, { force: true });
      writePointer({
        id: edge.genId,
        metadata: {
          schema: "fleet-basebackup/v3",
          repoId: "canonical",
          position: { history: "h1", sequence: 1, revision: 1 },
          ledgerGeneration: 3,
        },
      });
      assert.throws(() => copyRepoId(edge.edgeRoot, edge.edgeUser), /no generation-3 activation certificate/u);

      // v4 with repo_id mismatch in ledger_meta or missing/empty ledger fails closed.
      writePointer({
        id: edge.genId,
        metadata: {
          schema: "fleet-basebackup/v4",
          repoId: "canonical",
          position: { history: "h1", sequence: 1, revision: 1 },
          ledgerGeneration: 3,
        },
      });
      assert.throws(
        () => synthesizeReplicaActivationCertificate(replicaLedger, "wrong-repo"),
        /differs from replica pointer repoId/u,
      );
      assert.throws(
        () => synthesizeReplicaActivationCertificate(path.join(parent, "absent.sqlite"), "canonical"),
        /missing ledger/u,
      );
      truncateSync(replicaLedger);
      assert.throws(() => copyRepoId(edge.edgeRoot, edge.edgeUser), /empty ledger/u);
    } finally {
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  };

  case18 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-oldcopy-v4-e2e-"));
    try {
      const seeded = await createSeededHotColdSource(path.join(parent, "seeded"));
      const edge = await createRemoteEdgeScaffold(parent, { genId: "gen-v4-hotcold" });
      await copyTree(path.join(seeded.source, ".harness"), edge.replicaHarness, { platform: "win32" });

      // Remove activation.json AND the deferred cold blob (>= 64 KiB done-task artifact) from the v4 replica.
      const sourceActivation = path.join(
        edge.replicaHarness,
        "store",
        "generations",
        "3",
        "ledger.sqlite.activation.json",
      );
      const sourceColdObj = path.join(
        edge.replicaHarness,
        "store",
        "generations",
        "3",
        "objects",
        "sha256",
        seeded.coldArtifactSha.slice(0, 2),
        seeded.coldArtifactSha.slice(2),
      );
      const sourceHotObj = path.join(
        edge.replicaHarness,
        "store",
        "generations",
        "3",
        "objects",
        "sha256",
        seeded.hotPlanSha.slice(0, 2),
        seeded.hotPlanSha.slice(2),
      );
      rmSync(sourceActivation, { force: true });
      rmSync(sourceColdObj, { force: true });
      assert.equal(existsSync(sourceActivation), false, "source v4 replica has no activation.json");
      assert.equal(existsSync(sourceColdObj), false, "cold blob is deferred and absent on disk");
      assert.equal(existsSync(sourceHotObj), true, "hot blob remains present on disk");

      writeFileSync(
        path.join(edge.viewDir, "current.json"),
        JSON.stringify({
          id: edge.genId,
          metadata: {
            schema: "fleet-basebackup/v4",
            repoId: "canonical",
            readerProfile: { personId: "owner", nodeId: edge.nodeId },
            position: { history: "hist-v4", sequence: 4, revision: seeded.headRevision },
            ledgerGeneration: 3,
            projectionSchema: 41,
          },
        }),
        "utf8",
      );

      const resolved = resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser);
      assert.equal(resolved.replica?.schema, "fleet-basebackup/v4");
      assert.equal(resolved.replica?.ledgerGeneration, 3);
      assert.equal(resolved.replica?.replicaRevision, seeded.headRevision);

      const idInfo = copyRepoId(edge.edgeRoot, edge.edgeUser);
      assert.equal(idInfo.repoId, "canonical");
      assert.equal(idInfo.certificate, null);
      assert.equal(idInfo.activationRevision, seeded.headRevision);
      assert.equal(idInfo.synthesizedFrom, "fleet-basebackup/v4");
      assert.equal(existsSync(sourceActivation), false, "copyRepoId never writes to the source v4 replica");

      const ws = path.join(parent, "ws-v4");
      const snap = await snapshotRepository(edge.edgeRoot, ws, { platform: "win32", userRoot: edge.edgeUser });
      assert.equal(snap.replicaSchema, "fleet-basebackup/v4");
      assert.equal(existsSync(sourceActivation), false, "snapshotRepository never writes to the source v4 replica");
      assert.equal(
        existsSync(path.join(ws, ".harness", "store", "generations", "3", "ledger.sqlite.activation.json")),
        true,
        "isolated temp workspace receives synthesized activation.json",
      );
      assert.ok(
        !JSON.stringify(snap).includes("test-v4-credential-must-not-be-copied"),
        "credential never enters steps",
      );

      // 1. Warm attach + full cold rebuild on v4 replica with missing cold blob and no activation.json.
      const outWarm = path.join(parent, "out-v4-warm");
      const warmArgs = ["--tier", "full", "--source", edge.edgeRoot, "--out", outWarm, "--attach-timeout-ms", "120000"],
        warmEnv = { ...process.env, HARNESS_DAEMON_USER_ROOT: edge.edgeUser },
        credentialFile = fleetEdgeConfigPath(edge.edgeUser, "canonical"),
        savedCredentialConfig = readFileSync(credentialFile);
      let warmResult;
      try {
        // Corrupt data makes an accidental credential-config read fail on every platform.
        writeFileSync(credentialFile, "{credential-config-must-not-be-read", "utf8");
        if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
          const probe = [
            'import assert from "node:assert/strict";',
            'import { readFileSync } from "node:fs";',
            'import { spawnSync } from "node:child_process";',
            `assert.throws(() => readFileSync(${JSON.stringify(credentialFile)}, "utf8"), (error) => error?.code === "EPERM");`,
            `const result = spawnSync(process.execPath, [${JSON.stringify(script)}, ...${JSON.stringify(warmArgs)}], { cwd: ${JSON.stringify(repoRoot)}, env: process.env, encoding: "utf8", timeout: 300_000 });`,
            "if (result.error) throw result.error;",
            'process.stdout.write(result.stdout ?? "");',
            'process.stderr.write(result.stderr ?? "");',
            "process.exitCode = result.status ?? 1;",
          ].join("\n");
          warmResult = spawnSync(
            "/usr/bin/sandbox-exec",
            [
              "-p",
              '(version 1)(allow default)(deny file-read-data (regex #"/fleet-edge\\.json$"))',
              process.execPath,
              "--input-type=module",
              "-e",
              probe,
            ],
            { encoding: "utf8", cwd: repoRoot, env: warmEnv, timeout: 300_000 },
          );
        } else if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
          chmodSync(credentialFile, 0o000);
          try {
            assert.throws(() => readFileSync(credentialFile, "utf8"), /EACCES|EPERM/u);
            warmResult = runCommand(warmArgs, warmEnv);
          } finally {
            chmodSync(credentialFile, 0o600);
          }
        } else {
          warmResult = runCommand(warmArgs, warmEnv);
        }
      } finally {
        writeFileSync(credentialFile, savedCredentialConfig, { mode: 0o600 });
        chmodSync(credentialFile, 0o600);
      }
      assert.equal(warmResult.status, 0, `${warmResult.stdout}\n${warmResult.stderr}`);
      const warmReceipt = JSON.parse(warmResult.stdout);
      assert.equal(warmReceipt.ok, true, JSON.stringify(warmReceipt.failures));
      assert.equal(warmReceipt.tier, "full");
      assert.deepEqual(warmReceipt.failures, []);
      assert.equal(warmReceipt.copy.replicaSchema, "fleet-basebackup/v4");
      assert.equal(warmReceipt.attach.record.event, "repo_attach_completed");
      assert.equal(warmReceipt.coldRebuild.watermark, seeded.headRevision);
      assert.equal(warmReceipt.coldRebuild.sourceRevision, seeded.headRevision);
      assert.equal(warmReceipt.deferredColdBlobs?.scanned, true);
      assert.equal(warmReceipt.deferredColdBlobs?.deferredMissingColdObjects, 1);
      assert.equal(warmReceipt.deferredColdBlobs?.missingHotObjects, 0);
      assert.ok(warmReceipt.deferredColdBlobs?.deferredMissesResolved >= 1);
      assert.equal(existsSync(sourceActivation), false, "source v4 replica remains untouched after full run");
      assert.deepEqual(judgeOldDataCopyReceipt(warmResult.stdout, warmReceipt.build.headCommit, "full"), {
        ok: true,
        tier: "full",
      });

      // 2. Cold attach (simulating schema bump / cold projection rebuild during daemon attach on fresh v4 node).
      const outCold = path.join(parent, "out-v4-cold");
      const coldResult = runCommand(
        [
          "--tier",
          "full",
          "--source",
          edge.edgeRoot,
          "--out",
          outCold,
          "--cold-attach",
          "--attach-timeout-ms",
          "120000",
        ],
        { ...process.env, HARNESS_DAEMON_USER_ROOT: edge.edgeUser },
      );
      assert.equal(coldResult.status, 0, `${coldResult.stdout}\n${coldResult.stderr}`);
      const coldReceipt = JSON.parse(coldResult.stdout);
      assert.equal(coldReceipt.ok, true, JSON.stringify(coldReceipt.failures));
      assert.equal(coldReceipt.attach.record.event, "repo_attach_completed");
      assert.equal(
        coldReceipt.warmProjection.preserved,
        false,
        "cold attach must not report warm projection preserved",
      );
      assert.equal(coldReceipt.coldRebuild.watermark, seeded.headRevision);
      assert.equal(coldReceipt.deferredColdBlobs?.deferredMissingColdObjects, 1);
      assert.equal(coldReceipt.deferredColdBlobs?.missingHotObjects, 0);
      assert.deepEqual(judgeOldDataCopyReceipt(coldResult.stdout, coldReceipt.build.headCommit, "full"), {
        ok: true,
        tier: "full",
      });

      // 3. Negative control: deleting a HOT blob from the v4 replica must fail closed (never masked as cold).
      rmSync(sourceHotObj, { force: true });
      const hotMissingResult = runCommand(
        ["--tier", "full", "--source", edge.edgeRoot, "--cold-attach", "--attach-timeout-ms", "120000"],
        { ...process.env, HARNESS_DAEMON_USER_ROOT: edge.edgeUser },
      );
      assert.notEqual(hotMissingResult.status, 0, "missing hot blob on v4 replica must fail closed");
      const hotMissingReceipt = JSON.parse(hotMissingResult.stdout);
      assert.equal(hotMissingReceipt.ok, false);
      assert.match(JSON.stringify(hotMissingReceipt.failures), /missing or has size-mismatched hot object/u);
      assert.equal(
        existsSync(hotMissingReceipt.cleanup.tempRoot),
        false,
        "temp root cleaned up after fail-closed error",
      );
    } finally {
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  };

  case19 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-oldcopy-edge-eperm-"));
    try {
      const seeded = await createSourceFixture(path.join(parent, "seeded"));
      const edge = await createRemoteEdgeScaffold(parent, {
        repoId: "canonical",
        nodeId: "node-edge-sandbox",
        genId: "gen-sandbox-1",
      });
      await copyTree(path.join(seeded, ".harness"), edge.replicaHarness, { platform: "win32" });
      writeFileSync(
        path.join(edge.viewDir, "current.json"),
        JSON.stringify({
          id: edge.genId,
          metadata: {
            schema: "fleet-basebackup/v4",
            repoId: "canonical",
            readerProfile: null,
            position: { history: "hist-1", sequence: 1, revision: 1 },
            ledgerGeneration: 3,
            projectionSchema: 38,
          },
        }),
        "utf8",
      );

      const credentialFile = fleetEdgeConfigPath(edge.edgeUser, "canonical");
      const credentialDir = path.dirname(credentialFile);

      // 1. Cross-platform/POSIX unreadable credential directory + file control:
      // even when fleet-edge.json contains invalid bytes or 0o000 permissions, replica resolution never opens it.
      writeFileSync(credentialFile, "{corrupted-secret-file-never-read", "utf8");
      const resolvedFromCorruptSecret = resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser);
      assert.equal(realpathSync(resolvedFromCorruptSecret.dataLocalRoot), realpathSync(edge.replicaHarness));
      assert.equal(copyRepoId(edge.edgeRoot, edge.edgeUser).repoId, "canonical");

      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        chmodSync(credentialFile, 0o000);
        chmodSync(credentialDir, 0o000);
        try {
          // Positive control: attempting to read fleet-edge.json fails with permission denied.
          assert.throws(() => readFileSync(credentialFile, "utf8"), /EACCES|EPERM/u);
          const resolved = resolveSourceDataRoot(edge.edgeRoot, edge.edgeLocal, edge.edgeUser);
          assert.equal(realpathSync(resolved.dataLocalRoot), realpathSync(edge.replicaHarness));
          const ws = path.join(parent, "ws-unreadable-cred");
          const snap = await snapshotRepository(edge.edgeRoot, ws, { platform: "win32", userRoot: edge.edgeUser });
          assert.equal(existsSync(path.join(ws, "fleet-edge.json")), false);
          assert.ok(snap.steps.some((step) => step.item === "fleet-edge-replica"));
        } finally {
          chmodSync(credentialDir, 0o700);
          chmodSync(credentialFile, 0o600);
        }
      }

      // 2. macOS sandbox-exec EPERM positive & negative controls matching worker credential sandbox.
      if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
        const moduleUrl = new URL("../old-data-copy-evidence.mjs", import.meta.url).href;
        const script = [
          'import assert from "node:assert/strict";',
          'import { readFileSync, realpathSync } from "node:fs";',
          `import { copyRepoId, resolveSourceDataRoot } from ${JSON.stringify(moduleUrl)};`,
          `const credPath = ${JSON.stringify(credentialFile)};`,
          "assert.throws(() => readFileSync(credPath, 'utf8'), (err) => err && err.code === 'EPERM');",
          `const out = resolveSourceDataRoot(${JSON.stringify(edge.edgeRoot)}, ${JSON.stringify(edge.edgeLocal)}, ${JSON.stringify(edge.edgeUser)});`,
          `assert.equal(realpathSync(out.dataLocalRoot), realpathSync(${JSON.stringify(edge.replicaHarness)}));`,
          `assert.equal(copyRepoId(${JSON.stringify(edge.edgeRoot)}, ${JSON.stringify(edge.edgeUser)}).repoId, "canonical");`,
          'console.log("SANDBOX_EPERM_PROOF_OK");',
        ].join("\n");
        const sandboxed = spawnSync(
          "/usr/bin/sandbox-exec",
          [
            "-p",
            '(version 1)(allow default)(deny file-read-data (regex #"/fleet-edge\\.json$"))',
            process.execPath,
            "--input-type=module",
            "-e",
            script,
          ],
          { encoding: "utf8" },
        );
        assert.equal(sandboxed.status, 0, `${sandboxed.stdout}\n${sandboxed.stderr}`);
        assert.match(sandboxed.stdout, /SANDBOX_EPERM_PROOF_OK/u);
      }
    } finally {
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  };

  return { case17, case18, case19 };
}
