// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  utimesSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { readJsonlTail, singleJsonlFile } from "../src/daemon-host/observe-jsonl-tail.ts";
import {
  dispatchStreamPath,
  openDispatchStream,
  appendRuntimeWorkerRecord,
} from "../src/daemon-host/dispatch-stream.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { startDaemon, type RunningDaemon } from "../src/daemon-host/runtime.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell, registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  INITIAL_SETTINGS_V1,
  SETTINGS_FIELD_GROUPS,
  SETTINGS_FIELD_PRESENTATION,
  settingsUpdateInputFields,
} from "@harness-anything/kernel";
import { openGuiCatalog } from "../src/daemon-host/gui-catalog.ts";
import {
  validateCatalogPreset,
  validateCatalogRereadReceipt,
  validateCatalogSnapshot,
} from "../src/daemon-host/gui-s3-control.ts";
import { fixtureDaemonHello } from "./fixtures/daemon-hello.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import net from "node:net";
import { streamDaemonFacetAt } from "../src/daemon-host/client/local-json-rpc-stream.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { createHash, randomUUID } from "node:crypto";
import * as tar from "tar";
import { zstdCompressSync } from "node:zlib";
import {
  BASE_BACKUP_ARCHIVE_ROOT,
  openReplicationSlots,
  type BaseBackupMetadata,
  type BaseBackupObjectEntry,
  type ReplicationPosition,
} from "@harness-anything/storage";
import {
  BASEBACKUP_V4_CAPABILITY,
  OBJECT_SYNC_PIPELINE_CAPABILITY,
  REPLICATION_OBJECT_MANIFEST_BATCH,
  REPLICATION_OBJECT_MANIFEST_BATCH_V3,
  ReplicationDecoder,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_ZSTD_CAPABILITY,
  SNAPSHOT_RESUME_CAPABILITY,
  serializeReplicationWireFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";
import { isInterruptedObjectStagingName } from "../src/fleet-sync/fleet/object-staging-layout.ts";
import { replicaGenerationReaders } from "../src/fleet-sync/fleet/replica-generation.ts";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { runWalSender, type ReplicationSource } from "../src/daemon-host/fleet/walsender.ts";
import { G1_METRICS, G1_OPERATIONS, measureWriteCostScaling } from "./fixtures/g1-write-cost-scaling.ts";

describe("observe-jsonl-tail.integration.test.ts", () => {
  for (const filtered of [false, true]) {
    for (const leadingBlank of [false, true]) {
      test(`backward JSONL scan consumes a leading newline once (filtered=${filtered}, fileStart=${leadingBlank})`, async () => {
        const root = mkdtempSync(path.join(tmpdir(), "ha-jsonl-boundary-")),
          file = path.join(root, "records.jsonl"),
          // The final 64 KiB window starts with the preceding record's newline.
          // At that boundary a negative lastIndexOf offset searches from the end again.
          record = JSON.stringify({ seq: 1, body: "" }),
          tail = `${JSON.stringify({ seq: 1, body: "x".repeat(65_534 - record.length) })}\n`,
          seen = new Set<unknown>();
        writeFileSync(file, `${leadingBlank ? "\n" : '{"seq":0}\n'}${tail}`);
        try {
          const started = performance.now(),
            page = await readJsonlTail(
              "dispatch",
              "history",
              undefined,
              () => singleJsonlFile(file),
              (row) => {
                // Turns an otherwise unbounded CPU loop into a deterministic assertion failure.
                assert.equal(seen.has(row.seq), false, `record ${String(row.seq)} was parsed twice`);
                seen.add(row.seq);
                return filtered ? null : row;
              },
            );
          console.log(
            `JSONL boundary: filtered=${filtered} fileStart=${leadingBlank} elapsedMs=${performance.now() - started}`,
          );
          assert.equal(page.done, true);
          assert.deepEqual([...seen], leadingBlank ? [1] : [1, 0]);
          assert.deepEqual(
            page.items.map((row) => row.seq),
            filtered ? [] : leadingBlank ? [1] : [0, 1],
          );
        } finally {
          removeTempRepository(root);
        }
      });
    }
  }

  test("an aligned dispatch history request leaves an isolated daemon responsive through shutdown", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-jsonl-daemon-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "jsonl-drain",
      dispatchId = "dispatch_0123456789abcdef01234567",
      opened = Promise.withResolvers<void>(),
      closing = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let daemon: RunningDaemon | undefined;
    mkdirSync(rootDir);
    for (const args of [
      ["init", "--quiet"],
      ["config", "user.name", "JSONL Test"],
      ["config", "user.email", "jsonl@example.invalid"],
      ["commit", "--allow-empty", "--quiet", "-m", "fixture base"],
    ])
      execFileSync("git", ["-C", rootDir, ...args]);
    signInPolicyTestUser(userRoot, "jsonl-observer", [repoId], "admin");
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    try {
      const started = await startDaemon({
        daemonId: repoId,
        userRoot,
        openCell: async (input) => {
          const cell = await openBootstrappedRepoCell(input);
          opened.resolve();
          return {
            ...cell,
            close: async () => {
              closing.resolve();
              await release.promise;
              await cell.close();
            },
          };
        },
      });
      assert.ok("stop" in started);
      daemon = started;
      await opened.promise;
      openDispatchStream(rootDir, {
        dispatchId,
        taskId: "task-jsonl",
        executionId: "execution-jsonl",
        runtimeSessionId: "runtime-jsonl",
        instanceId: "test",
        kindId: "codex",
        startedAt: "2026-11-03T13:00:00.000Z",
      });
      const record = { kind: "provider_event", event: { type: "ignored" }, body: "" },
        tail = { ...record, body: "x".repeat(65_534 - JSON.stringify(record).length) };
      appendFileSync(dispatchStreamPath(rootDir, dispatchId), `${JSON.stringify(tail)}\n`);
      const began = performance.now(),
        page = await requestDaemonJsonRpcAt(daemon.endpoint, "observe.tail", {
          repo: { repoId },
          payload: { kind: "dispatch", direction: "history", dispatchId },
        });
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.equal(page.done, true);
      assert.deepEqual(page.items, []);
      const readMs = performance.now() - began,
        stopBegan = performance.now(),
        stopped = daemon.stop();
      await closing.promise;
      const status = await requestDaemonJsonRpcAt(daemon.endpoint, "daemon.status", {});
      assert.equal(status.ok, true, JSON.stringify(status));
      assert.match(String(status.summary), /Stopping: draining \d+ queued write\(s\), \d+ attaching/u);
      const refused = await requestDaemonJsonRpcAt(daemon.endpoint, "observe.tail", {
        repo: { repoId },
        payload: { kind: "dispatch", direction: "history", dispatchId },
      });
      assert.equal(refused.code, "daemon_stopping", JSON.stringify(refused));
      release.resolve();
      await stopped;
      console.log(`isolated daemon: historyMs=${readMs} shutdownMs=${performance.now() - stopBegan}`);
    } finally {
      release.resolve();
      await daemon?.stop();
      removeTempRepository(parent);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/gui-catalog.integration.test.ts
describe("gui-catalog.integration.test.ts", () => {
  const write = (target: string, body: string) => {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  };

  const openCatalog = () =>
    openGuiCatalog({ repoId: "catalog-test", rootDir: process.cwd(), readSettings: () => INITIAL_SETTINGS_V1 });

  test("GUI catalog projection uses canonical inventory without source paths or placeholders", async () => {
    const catalog = openCatalog();
    const snapshot = await catalog.snapshot();
    assert.deepEqual(validateCatalogSnapshot(snapshot), []);
    assert.equal(snapshot.presets.length, 14);
    assert.equal(
      snapshot.presets.every((row) => !("source" in row)),
      true,
    );
    // 负例:adapter 目录面已随 packages/adapters 退役;闭形状快照不得再带 adapters 字段。
    assert.equal(Object.hasOwn(snapshot, "adapters"), false);
    const detail = await catalog.preset({ presetId: snapshot.presets[0]!.id });
    assert.deepEqual(validateCatalogPreset(detail), []);
    assert.doesNotMatch(JSON.stringify(detail), /packageSource/u);
    assert.deepEqual(
      validateCatalogRereadReceipt(await catalog.reread({ expectedDigest: snapshot.catalogDigest })),
      [],
    );
  });

  test("GUI catalog carries the settings field contract derived from the kernel single source", async () => {
    const snapshot = await openCatalog().snapshot();
    assert.deepEqual(validateCatalogSnapshot(snapshot), []);
    // 与 kernel 动作目录同一单源:GUI 设置表单的派生面不是 daemon 手抄清单;分组与逐项
    // 解释(group/effect/defaultValue)同样从声明源投影,GUI 不另写一份分组表。
    assert.deepEqual(
      snapshot.settingsFields,
      settingsUpdateInputFields.map(({ field, description, type, required, enum: values }) => ({
        field,
        ...(description ? { description } : {}),
        type,
        required,
        ...(values ? { enum: [...values] } : {}),
        ...SETTINGS_FIELD_PRESENTATION.find((row) => row.field === field),
      })),
    );
    // 有序分组面:声明源的组序,advanced 仅在为真时携带。
    assert.deepEqual(
      snapshot.settingsGroups,
      SETTINGS_FIELD_GROUPS.map((group) => ({
        id: group.id,
        ...("advanced" in group && group.advanced ? { advanced: true } : {}),
      })),
    );
    // 修复前的漂移四字段必须在契约面里。
    const names = new Set(snapshot.settingsFields.map(({ field }) => field));
    for (const expected of ["roles", "reviewIndependence", "reviewReturnBudget"])
      assert.ok(names.has(expected), `${expected} missing from snapshot settingsFields`);
  });

  test("GUI catalog preset read carries resolver document bodies (route A: single read surface)", async () => {
    const catalog = openCatalog();
    const snapshot = await catalog.snapshot();
    const detail = (await catalog.preset({ presetId: snapshot.presets[0]!.id })) as {
      readonly resolved: {
        readonly documents: ReadonlyArray<{
          readonly slot: string;
          readonly path: string;
          readonly body: string;
          readonly mediaType: string;
        }>;
      };
    };
    // 包内文档正文是详情页的唯一内容来源:每行都有非空 body 与合法 mediaType。
    assert.ok(detail.resolved.documents.length > 0);
    for (const document of detail.resolved.documents) {
      assert.equal(typeof document.slot, "string");
      assert.equal(typeof document.path, "string");
      assert.ok(document.body.length > 0);
      assert.ok(["text/markdown", "text/plain"].includes(document.mediaType));
    }
    // 闭形状 fail-closed:缺 documents 字段或 body 不是字符串都拒收。
    const withoutDocuments = JSON.parse(JSON.stringify(detail)) as Record<string, unknown>,
      resolved = withoutDocuments.resolved as Record<string, unknown>;
    delete resolved.documents;
    assert.ok(validateCatalogPreset(withoutDocuments).some((error) => error.includes("documents")));
    const withBadBody = JSON.parse(JSON.stringify(detail)) as Record<string, unknown>,
      badResolved = withBadBody.resolved as { documents: ReadonlyArray<Record<string, unknown>> };
    badResolved.documents[0]!.body = 42;
    assert.ok(validateCatalogPreset(withBadBody).some((error) => error.includes("catalog preset document")));
  });

  test("GUI catalog preset read carries only detail-page consumed fields (review#4 §10.1 narrowing)", async () => {
    const catalog = openCatalog();
    const snapshot = await catalog.snapshot();
    const detail = (await catalog.preset({ presetId: snapshot.presets[0]!.id })) as {
      readonly preset: Record<string, unknown>;
      readonly resolved: {
        readonly documents: ReadonlyArray<Record<string, unknown>>;
      } & Record<string, unknown>;
    };
    // 读面收窄:详情页无消费者的字段不出现在 daemon response(GUI 消费者集合见
    // PresetDetailView.tsx / components/presetDetail/)。
    assert.equal("title" in detail.preset, false);
    assert.equal("profiles" in detail.preset, false);
    assert.equal("identity" in detail.resolved, false);
    for (const document of detail.resolved.documents) assert.equal("requiredAnchors" in document, false);
    // 闭形状 fail-closed:把删掉的字段塞回去必须被拒(每个字段一行否定对照)。
    const readded = JSON.parse(JSON.stringify(detail)) as {
      preset: Record<string, unknown>;
      resolved: { documents: ReadonlyArray<Record<string, unknown>> } & Record<string, unknown>;
    };
    readded.preset.title = "narrowed";
    readded.preset.profiles = [];
    readded.resolved.identity = {};
    readded.resolved.documents[0]!.requiredAnchors = [];
    const errors = validateCatalogPreset(readded);
    for (const field of ["manifest.title", "manifest.profiles", "resolved.identity", "document.requiredAnchors"])
      assert.ok(
        errors.some((error) => error.includes(field)),
        `${field} must be rejected by the closed shape: ${JSON.stringify(errors)}`,
      );
  });

  test("GUI catalog carries the settings selector value faces: preset profiles and governance scaffolds", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-catalog-settings-faces-"));
    try {
      write(
        path.join(root, "harness/governance/task-scaffold.json"),
        JSON.stringify({ schema: "task-scaffold/v1", replaceTemplate: [], addDocument: [] }),
      );
      write(
        path.join(root, "harness/governance/repository-scaffold.json"),
        JSON.stringify({ schema: "repository-scaffold/v1", replaceTemplate: [], addDocument: [] }),
      );
      write(
        path.join(root, "harness/governance/generated/task-scaffold.json"),
        JSON.stringify({ schema: "task-scaffold/v1", replaceTemplate: [], addDocument: [] }),
      );
      write(
        path.join(root, "harness/governance/nested/archive/repository-scaffold.json"),
        JSON.stringify({ schema: "repository-scaffold/v1", replaceTemplate: [], addDocument: [] }),
      );
      const catalog = openGuiCatalog({
          repoId: "catalog-settings-faces",
          rootDir: root,
          readSettings: () => INITIAL_SETTINGS_V1,
        }),
        snapshot = await catalog.snapshot();
      assert.deepEqual(validateCatalogSnapshot(snapshot), []);
      // 取值面来自 resolver 解码的 manifest:每个 valid preset 都带 profile 清单。
      assert.ok(snapshot.presets.length > 0);
      for (const row of snapshot.presets) {
        assert.ok(Array.isArray(row.profiles), `${row.id} must carry a profiles array`);
        if (row.validity === "valid")
          assert.ok(
            row.profiles.some((profile) => profile.id === row.defaultProfile),
            `${row.id} must list its defaultProfile`,
          );
      }
      assert.deepEqual(snapshot.scaffolds, {
        task: ["governance/task-scaffold.json"],
        repository: ["governance/repository-scaffold.json"],
      });
      assert.equal(Object.hasOwn(snapshot, "ciWorkflows"), false);
      // 验收人取值面的 bundled 层:真实 bundled 资产,默认值 closeout-reviewer 必须在面里。
      assert.ok(snapshot.bundledAgents.includes("closeout-reviewer"));
      // 阴性对照:闭形状必须拒掉缺 profiles / 缺 scaffolds / 形状错的 scaffolds 与两个新集合。
      const withoutProfiles = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      for (const row of withoutProfiles.presets as Record<string, unknown>[]) delete row.profiles;
      assert.ok(validateCatalogSnapshot(withoutProfiles).some((error) => error.includes("profiles")));
      const withoutScaffolds = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      delete withoutScaffolds.scaffolds;
      assert.ok(validateCatalogSnapshot(withoutScaffolds).some((error) => error.includes("scaffolds")));
      const badScaffolds = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      (badScaffolds.scaffolds as Record<string, unknown>).task = ["", 3];
      assert.ok(validateCatalogSnapshot(badScaffolds).some((error) => error.includes("scaffold paths")));
      const withoutBundled = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      delete withoutBundled.bundledAgents;
      assert.ok(validateCatalogSnapshot(withoutBundled).some((error) => error.includes("bundledAgents")));
      const badProfileRow = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      ((badProfileRow.presets as Record<string, unknown>[])[0]!.profiles as Record<string, unknown>[])[0]!.extra = true;
      assert.ok(validateCatalogSnapshot(badProfileRow).some((error) => error.includes("catalog preset profile")));
    } finally {
      removeTempRepository(root);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/gui-s3-resident.integration.test.ts
describe("gui-s3-resident.integration.test.ts", () => {
  test(
    "a caller that names a response deadline gets a classified failure instead of an open-ended silent socket",
    { timeout: 300_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "daemon-response-deadline-")),
        endpoint = localUserDaemonEndpoint(root, "response-deadline");
      const server = net.createServer((socket) => {
        socket.on("data", (chunk) => {
          for (const line of String(chunk).split("\n").filter(Boolean)) {
            const request = JSON.parse(line) as { readonly id: number; readonly method: string };
            if (request.method === "protocol.hello")
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: fixtureDaemonHello() })}\n`);
          }
        });
      });
      mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
      await new Promise<void>((resolve) => server.listen(endpoint, resolve));
      try {
        await assert.rejects(
          () => requestDaemonJsonRpcAt(endpoint, "repo.task.run", {}, 2_000, 250),
          (error: unknown) => {
            assert.equal((error as { readonly code?: string }).code, "daemon_response_timeout");
            return /did not answer repo\.task\.run within 0\.25s/u.test(String(error));
          },
        );
        assert.deepEqual(
          await requestDaemonJsonRpcAt(
            endpoint,
            "protocol.hello",
            { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
            2_000,
            2_000,
          ),
          fixtureDaemonHello(),
        );
      } finally {
        server.close();
        removeTempRepository(root);
      }
    },
  );

  test(
    "a silent protocol.hello is reported as a startup wedge, never as a long write holding the queue",
    { timeout: 300_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "daemon-hello-deadline-")),
        endpoint = localUserDaemonEndpoint(root, "hello-deadline");
      const server = net.createServer(() => {
        /* accepts connections but never answers */
      });
      mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
      await new Promise<void>((resolve) => server.listen(endpoint, resolve));
      try {
        await assert.rejects(
          () => requestDaemonJsonRpcAt(endpoint, "repo.task.run", {}, 2_000, 250),
          (error: unknown) => {
            assert.equal((error as { readonly code?: string }).code, "daemon_response_timeout");
            assert.match(String(error), /did not answer protocol\.hello within 0\.25s/u);
            assert.match(String(error), /still starting \(repository attach\) or wedged during startup/u);
            assert.doesNotMatch(String(error), /long write is holding the workspace queue/u);
            return true;
          },
        );
      } finally {
        server.close();
        removeTempRepository(root);
      }
    },
  );

  test(
    "GUI S3 resident daemon bridge serves two RepoCells, catalog/runtime/control, secret rejection, and real PTY",
    { timeout: 300_000 },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-s3-resident-")),
        userRoot = path.join(parent, "user"),
        alpha = path.join(parent, "alpha"),
        beta = path.join(parent, "beta"),
        endpoint = localUserDaemonEndpoint(userRoot, "gui-s3"),
        executablePath = writeProviderExecutable(
          path.join(parent, "runtime-stub.mjs"),
          `if (process.argv[2] === "--version") console.log("resident-runtime-stub 1.0.0");\nprocess.exit(0);\n`,
        ),
        uid = process.getuid?.() ?? 0;
      signInPolicyTestUser(userRoot, "writer", ["alpha", "beta"], "admin");
      initRepo(alpha, "alpha", uid);
      initRepo(beta, "beta", uid);
      registerBootstrappedDaemonRepo({
        canonicalRoot: alpha,
        repoId: "alpha",
        userRoot,
        createConvenienceLinks: false,
      });
      registerBootstrappedDaemonRepo({ canonicalRoot: beta, repoId: "beta", userRoot, createConvenienceLinks: false });
      const locked = await openBootstrappedRepoCell({
        repoId: workspaceId("beta"),
        rootDir: canonicalRoot(beta),
        ownerId: "other-daemon",
      });
      let launched: Record<string, unknown> | null = null;
      const host = await openDaemonHost({
        daemonId: "gui-s3",
        userRoot,
        endpoint,
        runtimeDiscover: () => [
          {
            installationId: "installation-codex",
            kindId: "codex",
            executablePath,
            version: "1.0.0",
            observedAt: "2026-08-14T00:00:00.000Z",
          },
        ],
        runtimeLaunch: (prepared, persistence) => {
          appendRuntimeWorkerRecord(alpha, persistence.dispatchId, { kind: "process_started", pid: process.pid });
          launched = prepared as unknown as Record<string, unknown>;
          return {
            pid: process.pid,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: () => undefined,
            terminate: () => undefined,
          };
        },
      });
      await host.attachmentsSettled();
      await host.settleMaterialization(workspaceId("alpha"), "GUI bridge fixture ready");
      const transport = createUnixSocketTransportServer({
        daemonId: "gui-s3",
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: daemonBuildStamp(), authContext, emit }),
      });
      await transport.start();
      const rpc = (method: string, params: Record<string, unknown>) =>
        requestDaemonJsonRpcAt(endpoint, method, params, 2_000);
      try {
        await t.test("the GUI repository list is refused outside the local session transport", async () => {
          const remoteServer = createJsonRpcProtocolServer({
            host,
            build: daemonBuildStamp(),
            authContext: { transportKind: "fleet-tls" },
            emit: async () => undefined,
          });
          try {
            await remoteServer.handle({
              jsonrpc: "2.0",
              id: 1,
              method: "protocol.hello",
              params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
            });
            const denied = await remoteServer.handle({
              jsonrpc: "2.0",
              id: 2,
              method: "daemon.gui.system.read",
              params: {},
            });
            assert.ok(denied && !Array.isArray(denied) && "result" in denied);
            assert.equal((denied.result as Record<string, unknown>).code, "local_transport_required");
          } finally {
            remoteServer.close();
          }
        });
        const initial = await rpc("daemon.gui.system.read", {}),
          rows = initial.repos as Array<Record<string, unknown>>,
          attached = rows.find((row) => row.repoId === "alpha");
        assert.equal(initial.schema, "gui-system-status/v1");
        assert.equal(attached?.cellState, "attached");
        assert.equal(attached?.queueDepth, 0);
        assert.equal(attached?.lockState, "held");
        assert.equal(attached?.lastError, null);
        const unavailable = rows.find((row) => row.repoId === "beta");
        assert.equal(unavailable?.cellState, "unavailable");
        assert.equal(unavailable?.queueDepth, null);
        assert.equal(unavailable?.lockState, "unknown");
        assert.equal(typeof unavailable?.unavailableReason, "string");
        const refresh = await rpc("daemon.gui.control.request", {
          payload: { kind: "refresh", authorityRepoId: "alpha", reason: "resident test" },
        });
        assert.equal(refresh.outcome, "pending");
        const firstSettled = await waitReceipt(rpc, String(refresh.operationId));
        assert.equal(firstSettled.phase, "settled");
        t.diagnostic(`daemon-control-initial-refresh-ms=${controlSettlementMs(firstSettled)}`);
        const restart = await rpc("daemon.gui.control.request", {
          payload: { kind: "restart", authorityRepoId: "alpha" },
        });
        assert.equal(restart.outcome, "op_rejected");
        assert.equal((restart.error as Record<string, unknown>).code, "supervisor_required");
        assert.equal(typeof restart.operationId, "string");
        await locked.close();
        const retry = await rpc("daemon.gui.control.request", {
          payload: { kind: "refresh", authorityRepoId: "alpha" },
        });
        const retrySettled = await waitReceipt(rpc, String(retry.operationId));
        assert.equal(retrySettled.phase, "settled");
        t.diagnostic(`daemon-control-attach-refresh-ms=${controlSettlementMs(retrySettled)}`);
        const refreshed = await rpc("daemon.gui.system.read", {});
        assert.equal(
          (refreshed.repos as Array<Record<string, unknown>>).find((row) => row.repoId === "beta")?.cellState,
          "attached",
        );

        const catalog = await rpc("repo.gui.catalog.snapshot", { repo: { repoId: "alpha" } });
        assert.equal(catalog.schema, "gui-catalog-snapshot/v2");
        assert.equal((catalog.presets as unknown[]).length, 14);
        const reread = await rpc("repo.gui.catalog.reread", {
          repo: { repoId: "alpha" },
          payload: { expectedDigest: catalog.catalogDigest },
        });
        assert.equal(reread.schema, "catalog-reread-receipt/v1");
        assert.equal(reread.outcome, "applied");
        assert.equal(reread.beforeDigest, catalog.catalogDigest);
        assert.equal(reread.afterDigest, catalog.catalogDigest);
        const created = await rpc("daemon.runtimeInstance.create", {
          payload: {
            instanceId: "resident-codex",
            name: "Resident Codex",
            kindId: "codex",
            installationId: "installation-codex",
            providerId: "openai",
            models: ["runtime-test-model"],
            isolationState: "enforced",
            authMode: "subscription",
          },
        });
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const settingsUpdate = await rpc("repo.settings.update", {
          repo: { repoId: "alpha" },
          payload: {
            runtimeAllowedInstances: ["resident-codex"],
            expectedVersion: 1,
            idempotencyKey: "allow-resident-codex",
          },
        });
        assert.equal(settingsUpdate.outcome, "applied", JSON.stringify(settingsUpdate));
        const updated = await rpc("daemon.runtimeInstance.update", {
          payload: {
            instanceId: "resident-codex",
            models: ["runtime-test-model", "runtime-test-model-2"],
            defaultModel: "runtime-test-model-2",
          },
        });
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        const beforeSpawn = await rpc("daemon.runtimeInstance.list", { payload: {} });
        assert.equal((beforeSpawn.instances as Array<Record<string, unknown>>)[0]?.instanceId, "resident-codex");
        assert.deepEqual((beforeSpawn.instances as Array<Record<string, unknown>>)[0]?.models, [
          "runtime-test-model",
          "runtime-test-model-2",
        ]);
        assert.doesNotMatch(JSON.stringify(beforeSpawn), /credentialRef|executablePath/iu);
        const spawnedRuntime = await rpc("repo.agentRuntime.spawn", {
          repo: { repoId: "alpha" },
          payload: {
            runtimeInstanceId: "resident-codex",
            model: "runtime-test-model-2",
            cwd: { scope: "repo-root" },
            prompt: "Inspect",
            taskId: null,
            dispatchKey: "resident-runtime",
          },
        });
        assert.equal(spawnedRuntime.outcome, "applied");
        const overview = await rpc("repo.agentRuntime.overview", { repo: { repoId: "alpha" }, payload: {} }),
          session = (overview.sessions as Array<Record<string, unknown>>).find(
            (candidate) => candidate.runtimeSessionId === spawnedRuntime.runtimeSessionId,
          );
        assert.equal(session?.instanceId, "resident-codex");
        assert.equal((session?.definitionSnapshot as Record<string, unknown>).installationId, "installation-codex");
        assert.equal((session?.definitionSnapshot as Record<string, unknown>).model, "runtime-test-model-2");
        assert.equal(launched?.executablePath, executablePath);
        assert.deepEqual(launched?.args, [
          "exec",
          "--json",
          "--sandbox",
          "danger-full-access",
          "--model",
          "runtime-test-model-2",
          "--config",
          'web_search="disabled"',
          "--config",
          'shell_environment_policy={inherit="all",ignore_default_excludes=true,exclude=[],include_only=[]}',
          "-",
        ]);
        const launchedEnv = launched?.env as Record<string, unknown>;
        assert.match(
          String(process.platform === "win32" ? launchedEnv.USERPROFILE : launchedEnv.HOME),
          /runtime-instances[/\\]resident-codex[/\\]home$/u,
        );
        const secretRejected = await rpc("repo.agentRuntime.spawn", {
          repo: { repoId: "alpha" },
          payload: {
            runtimeInstanceId: "resident-codex",
            cwd: { scope: "repo-root" },
            prompt: "Inspect",
            taskId: null,
            dispatchKey: "bad",
            nested: { apiToken: "must-not-cross" },
          },
        });
        assert.equal(secretRejected.ok, false);
        assert.equal(secretRejected.code, "unknown_field");
        assert.doesNotMatch(JSON.stringify(secretRejected), /must-not-cross/u);

        const terminal = await rpc("repo.terminal.spawn", {
          repo: { repoId: "alpha" },
          payload: {
            idempotencyKey: "resident-pty",
            backend: "direct-pty",
            name: "Resident",
            cwd: { scope: "repo-root" },
            shellProfileId: process.platform === "win32" ? "powershell" : "sh",
          },
        });
        assert.equal(terminal.outcome, "applied", JSON.stringify(terminal));
        const frames: Array<Record<string, unknown>> = [];
        let attachmentId = "";
        const detachStream = await streamDaemonFacetAt({
          socketPath: endpoint,
          repoId: "alpha",
          method: "repo.terminal.attach",
          payload: { sessionId: terminal.sessionId as string, afterSeq: 0 },
          timeoutMs: 2_000,
          onValue: (value) => {
            const frame = value as Record<string, unknown>;
            if (frame.schema === "terminal-attach/v1") attachmentId = String(frame.attachmentId);
            else frames.push(frame);
          },
        });
        assert.equal(
          (
            await rpc("repo.terminal.resize", {
              repo: { repoId: "alpha" },
              payload: { sessionId: terminal.sessionId, cols: 101, rows: 32 },
            })
          ).state,
          "running",
        );
        // `echo` is a shell builtin in both the POSIX profiles and PowerShell, so this
        // round-trip exercises the terminal bridge without depending on shell syntax.
        await rpc("repo.terminal.input", {
          repo: { repoId: "alpha" },
          payload: {
            sessionId: terminal.sessionId,
            daemonGeneration: terminal.daemonGeneration,
            clientSeq: 1,
            utf8: "echo __S3_RESIDENT_PTY__\r",
          },
        });
        await eventually(() => terminalOutput(frames).includes("__S3_RESIDENT_PTY__"));
        assert.equal(
          (
            await rpc("repo.terminal.detach", {
              repo: { repoId: "alpha" },
              payload: { sessionId: terminal.sessionId, attachmentId },
            })
          ).state,
          "detached",
        );
        detachStream();
        assert.equal(
          (
            await rpc("repo.terminal.terminate", {
              repo: { repoId: "alpha" },
              payload: { sessionId: terminal.sessionId, confirmed: true },
            })
          ).state,
          "exited",
        );
      } finally {
        await transport.stop();
        await host.close();
        await locked.close();
        removeTempRepository(parent);
      }
    },
  );

  async function waitReceipt(
    rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    operationId: string,
  ): Promise<Record<string, unknown>> {
    // Unbounded: the test timeout is the hang guard; the receipt phase is the durable predicate.
    for (;;) {
      const receipt = await rpc("daemon.gui.control.receipt", { payload: { operationId } });
      if (receipt.phase === "settled" || receipt.phase === "failed") return receipt;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  function controlSettlementMs(receipt: Record<string, unknown>): number {
    return Date.parse(String(receipt.completedAt)) - Date.parse(String(receipt.requestedAt));
  }
  async function eventually(predicate: () => boolean): Promise<void> {
    for (;;) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  function terminalOutput(frames: readonly Record<string, unknown>[]): string {
    return frames
      .filter((frame) => frame.kind === "output" && typeof frame.utf8 === "string")
      .map((frame) => frame.utf8)
      .join("");
  }
  function initRepo(root: string, repoId: string, _uid: number): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    git(root, "init", "-q");
    git(root, "config", "user.name", "S3 Resident");
    git(root, "config", "user.email", "s3@example.invalid");
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );

    git(root, "add", "harness");
    git(root, "commit", "-qm", "fixture");
  }
  function git(root: string, ...args: string[]): void {
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  }
});

// Consolidated verbatim from packages/daemon/test/object-sync-pipeline.integration.test.ts
describe("object-sync-pipeline.integration.test.ts", () => {
  function createWirePeerPair(onCenterToEdge?: (frame: ReplicationFrame) => void): {
    readonly centerPeer: ReplicationPeer;
    readonly edgePeer: ReplicationPeer;
  } {
    const edgeDecoder = new ReplicationDecoder();
    const centerDecoder = new ReplicationDecoder();
    const toEdge: ReplicationFrame[] = [];
    const toCenter: ReplicationFrame[] = [];
    const edgeWaiters: Array<{ resolve: (frame: ReplicationFrame) => void; reject: (error: unknown) => void }> = [];
    const centerWaiters: Array<{ resolve: (frame: ReplicationFrame) => void; reject: (error: unknown) => void }> = [];
    const makeReceive =
      (queue: ReplicationFrame[], waiters: typeof edgeWaiters) =>
      async (signal?: AbortSignal): Promise<ReplicationFrame> => {
        signal?.throwIfAborted();
        const next = queue.shift();
        if (next) return next;
        return new Promise<ReplicationFrame>((resolve, reject) => {
          const onAbort = () => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(signal?.reason ?? new Error("aborted"));
          };
          const waiter = {
            resolve: (frame: ReplicationFrame) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(frame);
            },
            reject: (error: unknown) => {
              signal?.removeEventListener("abort", onAbort);
              reject(error);
            },
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          waiters.push(waiter);
        });
      };
    const makeSend =
      (
        decoder: ReplicationDecoder,
        queue: ReplicationFrame[],
        waiters: typeof edgeWaiters,
        hook?: (frame: ReplicationFrame) => void,
      ) =>
      async (frame: ReplicationFrame): Promise<void> => {
        hook?.(frame);
        const wire = serializeReplicationWireFrame(frame);
        const wireBuf = typeof wire === "string" ? Buffer.from(wire) : wire;
        for (const decoded of decoder.push(wireBuf)) {
          const waiter = waiters.shift();
          if (waiter) waiter.resolve(decoded);
          else queue.push(decoded);
        }
      };
    return {
      centerPeer: {
        send: makeSend(edgeDecoder, toEdge, edgeWaiters, onCenterToEdge),
        receive: makeReceive(toCenter, centerWaiters),
      },
      edgePeer: {
        send: makeSend(centerDecoder, toCenter, centerWaiters),
        receive: makeReceive(toEdge, edgeWaiters),
      },
    };
  }

  function sha256(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
  }

  function writeObjectFile(root: string, digest: string, bytes: Buffer): void {
    const file = path.join(root, digest.slice(0, 2), digest.slice(2));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }

  function publishedDigests(root: string): string[] {
    if (!existsSync(root)) return [];
    const digests: string[] = [];
    for (const prefix of readdirSync(root)) {
      if (!/^[0-9a-f]{2}$/u.test(prefix)) continue;
      for (const name of readdirSync(path.join(root, prefix))) {
        if (/^[0-9a-f]{62}$/u.test(name)) digests.push(`${prefix}${name}`);
      }
    }
    return digests;
  }

  function objectStagingDirs(stagingDir: string): string[] {
    if (!existsSync(stagingDir)) return [];
    return readdirSync(stagingDir).filter((name) => isInterruptedObjectStagingName(name));
  }

  async function tinyV4Archive(root: string): Promise<{ file: string; bytes: Buffer; sha256: string }> {
    const payloadDir = path.join(root, "payload");
    mkdirSync(path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT), { recursive: true });
    writeFileSync(path.join(payloadDir, "backup.json"), JSON.stringify({ ok: true }));
    const rawTar = path.join(root, "base.tar");
    await tar.create({ file: rawTar, cwd: payloadDir, portable: true, strict: true }, [
      "backup.json",
      BASE_BACKUP_ARCHIVE_ROOT,
    ]);
    const bytes = zstdCompressSync(readFileSync(rawTar));
    const file = path.join(root, "base.tar.zst");
    writeFileSync(file, bytes);
    return { file, bytes, sha256: sha256(bytes) };
  }

  function archiveFile(root: string): { file: string; bytes: Buffer; sha256: string } {
    const file = path.join(root, "base.tar.gz");
    const bytes = Buffer.from("archive-bytes");
    writeFileSync(file, bytes);
    return { file, bytes, sha256: sha256(bytes) };
  }

  test(
    "object-sync-pipeline/v1 overlaps manifest batches; a peer without the capability stays lockstep",
    { timeout: 120_000 },
    async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-object-pipeline-schedule-"));
      const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
      t.after(() => {
        slots.close();
        removeTempRepository(root);
      });
      const archive = archiveFile(root);
      const runSchedule = async (pipeline: boolean, schema: BaseBackupMetadata["schema"], count: number) => {
        const batch =
          schema === "fleet-basebackup/v4" ? REPLICATION_OBJECT_MANIFEST_BATCH : REPLICATION_OBJECT_MANIFEST_BATCH_V3;
        const objects: BaseBackupObjectEntry[] = Array.from({ length: count }, (_, index) => ({
          sha256: sha256(Buffer.from(`schedule-${schema}-${index}`)),
          size: 1,
          ...(schema === "fleet-basebackup/v4" ? { tier: "hot" as const } : {}),
        }));
        const metadata: BaseBackupMetadata = {
          schema,
          readerProfile: { personId: "owner", nodeId: "edge" },
          repoId: `repo-${schema}-${pipeline}`,
          position: { history: `hist-${pipeline}`, sequence: 3, revision: 3 },
          ledgerGeneration: 1,
          projectionSchema: 1,
        };
        const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
        const abort = new AbortController();
        let manifestsSent = 0;
        const pair = createWirePeerPair((frame) => {
          if (frame.type === "replica.objects.manifest") manifestsSent += 1;
        });
        const source: ReplicationSource = {
          read: () => null,
          wait: async () => undefined,
          acknowledged: async () => undefined,
          backup: async () => ({
            metadata,
            file: archive.file,
            size: archive.bytes.length,
            sha256: archive.sha256,
            mode: "split",
            objects,
            objectCount: objects.length,
            release: async () => undefined,
          }),
          object: () => {
            throw new Error("empty wants must not read objects");
          },
        };
        const sender = runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal });
        await pair.edgePeer.send({
          type: "replica.start",
          repoId: metadata.repoId,
          position: null,
          edgeBuildCommit: "schedule",
          taskEventShapeVersion: 1,
          capabilities: [
            SNAPSHOT_OBJECT_PACK_CAPABILITY,
            ...(schema === "fleet-basebackup/v4" ? [BASEBACKUP_V4_CAPABILITY] : []),
            ...(pipeline ? [OBJECT_SYNC_PIPELINE_CAPABILITY] : []),
          ],
        });
        for (;;) {
          const frame = await pair.edgePeer.receive(abort.signal);
          if (frame.type === "replica.backup.end") break;
        }
        const primed = pipeline && count > batch ? 2 : 1;
        const manifests = [];
        for (let index = 0; index < primed; index += 1) {
          const frame = await pair.edgePeer.receive(abort.signal);
          assert.equal(frame.type, "replica.objects.manifest");
          if (frame.type === "replica.objects.manifest") manifests.push(frame);
        }
        assert.equal(manifestsSent, primed);
        assert.equal(manifests[0]?.entries.length, Math.min(batch, count));
        assert.equal(manifests[0]?.done, primed === 1 && count <= batch);
        if (primed === 2) assert.equal(manifests[1]?.done, true);
        abort.abort(new Error("schedule observed"));
        await Promise.allSettled([sender]);
      };
      await runSchedule(false, "fleet-basebackup/v3", REPLICATION_OBJECT_MANIFEST_BATCH_V3 + 50);
      await runSchedule(true, "fleet-basebackup/v3", REPLICATION_OBJECT_MANIFEST_BATCH_V3 + 50);
      await runSchedule(true, "fleet-basebackup/v4", REPLICATION_OBJECT_MANIFEST_BATCH + 1);
    },
  );

  test("pipelined multi-batch sync installs every object byte", { timeout: 180_000 }, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-object-pipeline-bytes-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });
    const count = REPLICATION_OBJECT_MANIFEST_BATCH_V3 * 2 + 1;
    const blobs = new Map<string, Buffer>();
    const objects: BaseBackupObjectEntry[] = [];
    for (let index = 0; index < count; index += 1) {
      const body = Buffer.from(`body-${String(index).padStart(5, "0")}`);
      const digest = sha256(body);
      blobs.set(digest, body);
      objects.push({ sha256: digest, size: body.length });
    }
    const archive = archiveFile(root);
    const metadata: BaseBackupMetadata = {
      schema: "fleet-basebackup/v3",
      readerProfile: { personId: "owner", nodeId: "edge" },
      repoId: "repo-pipeline-bytes",
      position: { history: "hist-bytes", sequence: 4, revision: 4 },
      ledgerGeneration: 2,
      projectionSchema: 1,
    };
    const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
    const stagingDir = path.join(root, "edge", "staging");
    const objectPhase: string[] = [];
    const pair = createWirePeerPair((frame) => {
      if (
        frame.type === "replica.objects.manifest" ||
        frame.type === "replica.objects.pack" ||
        frame.type === "replica.objects.pack.end"
      )
        objectPhase.push(frame.type);
    });
    const requested: string[] = [];
    const source: ReplicationSource = {
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async () => ({
        metadata,
        file: archive.file,
        size: archive.bytes.length,
        sha256: archive.sha256,
        mode: "split",
        objects,
        objectCount: objects.length,
        release: async () => undefined,
      }),
      object: async function* (digest) {
        requested.push(digest);
        yield blobs.get(digest)!;
      },
    };
    const abort = new AbortController();
    let installed = 0;
    await pair.centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: "test",
      taskEventShapeVersion: 1,
      capabilities: [
        SNAPSHOT_RESUME_CAPABILITY,
        SNAPSHOT_BINARY_WIRE_CAPABILITY,
        SNAPSHOT_OBJECT_PACK_CAPABILITY,
        OBJECT_SYNC_PIPELINE_CAPABILITY,
      ],
    });
    await Promise.allSettled([
      runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal }),
      runWalReceiver({
        peer: {
          send: async (frame) => {
            if (frame.type === "replica.start")
              assert.ok(frame.capabilities?.includes(OBJECT_SYNC_PIPELINE_CAPABILITY));
            await pair.edgePeer.send(frame);
          },
          receive: (signal) => pair.edgePeer.receive(signal),
        },
        repoId: metadata.repoId,
        directory: stagingDir,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: abort.signal,
        target: {
          position: () => null,
          install: async (_file, _meta, _size, _sha, options) => {
            assert.ok(options?.stagedObjectsDir);
            for (const [digest, body] of blobs) {
              assert.deepEqual(
                readFileSync(path.join(options.stagedObjectsDir, digest.slice(0, 2), digest.slice(2))),
                body,
              );
            }
            installed = blobs.size;
          },
          apply: () => undefined,
          installObject: async () => undefined,
          project: async () => {
            abort.abort(new Error("done"));
          },
        },
      }),
    ]);
    assert.equal(installed, count);
    assert.equal(requested.length, count);
    assert.deepEqual(objectPhase, [
      "replica.objects.manifest",
      "replica.objects.manifest",
      "replica.objects.pack",
      "replica.objects.pack.end",
      "replica.objects.manifest",
      "replica.objects.pack",
      "replica.objects.pack.end",
      "replica.objects.pack",
      "replica.objects.pack.end",
    ]);
  });

  test("discardStaging keeps only the newest interrupted object directory until an explicit wipe", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-object-staging-keep-"));
    t.after(() => removeTempRepository(root));
    const staging = path.join(root, "staging");
    const objects = path.join(staging, `${randomUUID()}-objects`);
    const olderObjects = path.join(staging, `${randomUUID()}-objects`);
    writeObjectFile(objects, `${"ab"}${"c".repeat(62)}`, Buffer.from("kept"));
    writeObjectFile(olderObjects, `${"cd"}${"e".repeat(62)}`, Buffer.from("older"));
    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date();
    utimesSync(olderObjects, oldTime, oldTime);
    utimesSync(objects, newTime, newTime);
    mkdirSync(path.join(staging, "snapshots"), { recursive: true });
    writeFileSync(path.join(staging, "snapshots", "junk"), "x");
    const readers = replicaGenerationReaders(root);
    await readers.discardStaging();
    assert.equal(existsSync(objects), true);
    assert.equal(existsSync(olderObjects), false);
    assert.equal(existsSync(path.join(staging, "snapshots")), false);
    await readers.discardStaging({ preserveResumable: false });
    assert.equal(existsSync(objects), false);
  });

  test(
    "v4 resume reuses complete staging objects, ignores partial and short files, and deletes them after install",
    { timeout: 120_000 },
    async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-object-resume-reuse-"));
      const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
      t.after(() => {
        slots.close();
        removeTempRepository(root);
      });
      const archive = await tinyV4Archive(root);
      const bodies = [
        Buffer.from("complete-object"),
        Buffer.from("partial-object"),
        Buffer.from("short-object"),
        Buffer.from("same-size-object"),
      ];
      const entries = bodies.map((body) => ({ sha256: sha256(body), size: body.length, tier: "hot" as const }));
      const [complete, partial, short, corrupt] = entries;
      assert.ok(complete && partial && short && corrupt);
      const view = path.join(root, "edge");
      const staging = path.join(view, "staging");
      const previous = path.join(staging, `${randomUUID()}-objects`);
      writeObjectFile(previous, complete.sha256, bodies[0]!);
      const partialDir = path.join(previous, partial.sha256.slice(0, 2));
      mkdirSync(partialDir, { recursive: true });
      writeFileSync(path.join(partialDir, `${partial.sha256.slice(2)}.tmp-${randomUUID()}`), bodies[1]!);
      writeObjectFile(previous, short.sha256, bodies[2]!.subarray(0, bodies[2]!.length - 1));
      writeObjectFile(previous, corrupt.sha256, Buffer.alloc(bodies[3]!.length, 0));
      const metadata: BaseBackupMetadata = {
        schema: "fleet-basebackup/v4",
        readerProfile: { personId: "owner", nodeId: "edge" },
        repoId: "repo-resume",
        position: { history: "hist-resume", sequence: 6, revision: 6 },
        ledgerGeneration: 2,
        projectionSchema: 1,
      };
      const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
      const requested: string[] = [];
      const source: ReplicationSource = {
        read: () => null,
        wait: async () => undefined,
        acknowledged: async () => undefined,
        backup: async () => ({
          metadata,
          file: archive.file,
          size: archive.bytes.length,
          sha256: archive.sha256,
          mode: "split",
          objects: entries,
          objectCount: entries.length,
          release: async () => undefined,
        }),
        object: async function* (digest) {
          requested.push(digest);
          const body = bodies[entries.findIndex((entry) => entry.sha256 === digest)]!;
          yield body;
        },
      };
      const abort = new AbortController();
      const pair = createWirePeerPair();
      let position: ReplicationPosition | null = null;
      await pair.centerPeer.send({
        type: "replica.accept",
        centerBuildCommit: "test",
        taskEventShapeVersion: 1,
        capabilities: [
          SNAPSHOT_RESUME_CAPABILITY,
          SNAPSHOT_BINARY_WIRE_CAPABILITY,
          SNAPSHOT_OBJECT_PACK_CAPABILITY,
          BASEBACKUP_V4_CAPABILITY,
          OBJECT_SYNC_PIPELINE_CAPABILITY,
        ],
      });
      await Promise.allSettled([
        runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal }),
        runWalReceiver({
          peer: pair.edgePeer,
          repoId: metadata.repoId,
          directory: staging,
          quotaBytes: 32 * 1024 * 1024,
          maxBufferedBytes: 1024 * 1024,
          signal: abort.signal,
          target: {
            generationsDir: path.join(view, "generations"),
            position: () => position,
            install: async () => {
              position = metadata.position;
            },
            apply: () => undefined,
            installObject: async () => undefined,
            project: async () => {
              abort.abort(new Error("done"));
            },
          },
        }),
      ]);
      assert.deepEqual(requested.sort(), [partial.sha256, short.sha256, corrupt.sha256].sort());
      assert.deepEqual(objectStagingDirs(staging), []);
    },
  );

  test(
    "a cut during v4 object packs is reused by the next connection and not sent again",
    { timeout: 180_000 },
    async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-object-resume-cut-"));
      const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
      t.after(() => {
        slots.close();
        removeTempRepository(root);
      });
      const archive = await tinyV4Archive(root);
      const large = Buffer.alloc(5 * 1024 * 1024, 7);
      const small = Buffer.alloc(4 * 1024 * 1024, 9);
      const largeEntry = { sha256: sha256(large), size: large.length, tier: "hot" as const };
      const smallEntry = { sha256: sha256(small), size: small.length, tier: "hot" as const };
      const metadata: BaseBackupMetadata = {
        schema: "fleet-basebackup/v4",
        readerProfile: { personId: "owner", nodeId: "edge" },
        repoId: "repo-cut",
        position: { history: "hist-cut", sequence: 8, revision: 8 },
        ledgerGeneration: 2,
        projectionSchema: 1,
      };
      const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
      const view = path.join(root, "edge");
      const staging = path.join(view, "staging");
      const source = (requested: string[]): ReplicationSource => ({
        read: () => null,
        wait: async () => undefined,
        acknowledged: async () => undefined,
        backup: async () => ({
          metadata,
          file: archive.file,
          size: archive.bytes.length,
          sha256: archive.sha256,
          mode: "split",
          objects: [largeEntry, smallEntry],
          objectCount: 2,
          release: async () => undefined,
        }),
        object: async function* (digest) {
          requested.push(digest);
          yield digest === largeEntry.sha256 ? large : small;
        },
      });
      const accept = {
        type: "replica.accept" as const,
        centerBuildCommit: "test",
        taskEventShapeVersion: 1,
        capabilities: [
          SNAPSHOT_RESUME_CAPABILITY,
          SNAPSHOT_BINARY_WIRE_CAPABILITY,
          SNAPSHOT_OBJECT_PACK_CAPABILITY,
          BASEBACKUP_V4_CAPABILITY,
          OBJECT_SYNC_PIPELINE_CAPABILITY,
        ],
      };
      const firstAbort = new AbortController();
      const firstPair = createWirePeerPair();
      const firstRequested: string[] = [];
      let packs = 0;
      const firstCenterPeer: ReplicationPeer = {
        send: firstPair.centerPeer.send,
        receive: async (signal) => {
          const frame = await firstPair.centerPeer.receive(signal);
          if (frame.type === "replica.start") await firstPair.centerPeer.send(accept);
          return frame;
        },
      };
      await Promise.allSettled([
        runWalSender({
          peer: firstCenterPeer,
          source: source(firstRequested),
          slots,
          lease,
          signal: firstAbort.signal,
        }),
        runWalReceiver({
          peer: {
            send: (frame) =>
              firstPair.edgePeer.send(
                frame.type === "replica.start"
                  ? {
                      ...frame,
                      capabilities: frame.capabilities?.filter(
                        (capability) => capability !== SNAPSHOT_OBJECT_PACK_ZSTD_CAPABILITY,
                      ),
                    }
                  : frame,
              ),
            receive: async (signal) => {
              const frame = await firstPair.edgePeer.receive(signal);
              if (frame.type === "replica.objects.pack") {
                packs += 1;
              }
              if (frame.type === "replica.objects.pack.end" && packs === 1) firstAbort.abort(new Error("cut"));
              return frame;
            },
          },
          repoId: metadata.repoId,
          directory: staging,
          quotaBytes: 64 * 1024 * 1024,
          maxBufferedBytes: 1024 * 1024,
          signal: firstAbort.signal,
          target: {
            generationsDir: path.join(view, "generations"),
            position: () => null,
            install: async () => {
              throw new Error("cut before install");
            },
            apply: () => undefined,
            installObject: async () => undefined,
            project: async () => undefined,
          },
        }),
      ]);
      const left = objectStagingDirs(staging);
      assert.equal(left.length, 1);
      assert.deepEqual(publishedDigests(path.join(staging, left[0]!)), [largeEntry.sha256]);
      const secondAbort = new AbortController();
      const secondPair = createWirePeerPair();
      const secondRequested: string[] = [];
      let position: ReplicationPosition | null = null;
      const secondCenterPeer: ReplicationPeer = {
        send: secondPair.centerPeer.send,
        receive: async (signal) => {
          const frame = await secondPair.centerPeer.receive(signal);
          if (frame.type === "replica.start") await secondPair.centerPeer.send(accept);
          return frame;
        },
      };
      await Promise.allSettled([
        runWalSender({
          peer: secondCenterPeer,
          source: source(secondRequested),
          slots,
          lease,
          signal: secondAbort.signal,
        }),
        runWalReceiver({
          peer: secondPair.edgePeer,
          repoId: metadata.repoId,
          directory: staging,
          quotaBytes: 64 * 1024 * 1024,
          maxBufferedBytes: 1024 * 1024,
          signal: secondAbort.signal,
          target: {
            generationsDir: path.join(view, "generations"),
            position: () => position,
            install: async () => {
              position = metadata.position;
            },
            apply: () => undefined,
            installObject: async () => undefined,
            project: async () => secondAbort.abort(new Error("done")),
          },
        }),
      ]);
      assert.deepEqual(secondRequested, [smallEntry.sha256]);
      assert.deepEqual(objectStagingDirs(staging), []);
    },
  );
});

// Consolidated verbatim from packages/daemon/test/g1-write-cost-scaling.integration.test.ts
describe("g1-write-cost-scaling.integration.test.ts", () => {
  test("task-create retains its existing SQL row budget at the gate's 200-event scale", async () => {
    const measured = await measureWriteCostScaling(200),
      rows = measured.counts["task-create"].sqlRowsRead,
      budget = JSON.parse(readFileSync(new URL("../../../tools/gates/cost-budget.json", import.meta.url), "utf8"))
        .writeCostScaling.budgets["task-create"].sqlRowsRead;
    console.log(`G1_TASK_CREATE_ROWS_200 actual=${rows} budget=${budget}`);
    assert.ok(rows <= budget, `task-create read ${rows} SQL rows; existing budget is ${budget}`);
  });

  test("measureWriteCostScaling drives every G1 operation through the production daemon request path", async () => {
    const measured = await measureWriteCostScaling(5);
    assert.equal(measured.eventCount, 5);
    for (const counts of [measured.counts, measured.firstCall]) {
      assert.deepEqual(Object.keys(counts).sort(), [...G1_OPERATIONS].sort());
      for (const operation of G1_OPERATIONS) {
        const counters = counts[operation];
        assert.deepEqual(Object.keys(counters).sort(), [...G1_METRICS].sort(), operation);
        for (const metric of G1_METRICS)
          assert.ok(Number.isSafeInteger(counters[metric]) && counters[metric] >= 0, `${operation}.${metric}`);
      }
    }
    // The write window closes after the Git/worktree follower publication the write triggered, so a
    // write counts the follower's Git subprocesses; receipt-show appends nothing and triggers none.
    assert.ok(measured.counts["task-create"].gitProcesses > 0);
    assert.equal(measured.counts["receipt-show"].gitProcesses, 0);
    // Host-side reads never touch the writer worker or Git.
    assert.equal(measured.counts["task-list"].gitProcesses, 0);
  });

  test("measureWriteCostScaling costs the same on two independent ledgers of the same scale", async () => {
    // Measured one after the other, as the gate does: host-side reads share process-wide counters.
    const first = await measureWriteCostScaling(5),
      second = await measureWriteCostScaling(5);
    // Same fixed-content fixture at the same scale must cost the same regardless of which temp
    // directory or process ids the run happened to get.
    assert.deepEqual(first.counts, second.counts);
    assert.deepEqual(first.firstCall, second.firstCall);
  });

  test("work-task scaling changes one parent's child count while retaining the same ledger size", async () => {
    const small = await measureWriteCostScaling(5, { workTaskCount: 1 }),
      large = await measureWriteCostScaling(5, { workTaskCount: 2 });
    assert.deepEqual([small.eventCount, large.eventCount], [5, 5]);
    assert.deepEqual(Object.keys(small.counts), ["task-create"]);
    assert.deepEqual(large.counts, small.counts);
  });
});
