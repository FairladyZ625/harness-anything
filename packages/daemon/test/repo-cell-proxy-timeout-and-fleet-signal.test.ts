// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect } from "node:tls";
import type { Worker } from "node:worker_threads";
import {
  bindWriterGenerationToken,
  CONTRACT_VERSION_1_0,
  type DelegatedExecutionToken,
  INITIAL_SETTINGS_V1,
  type LeaseV1,
  localSettings,
  type LocalSettingsV1,
  readSettingsFacet,
  repositorySettings,
  reviewDigest,
  type RuntimeSession,
  submissionDigest,
  TASK_EVENT_SHAPE_COMPAT_VERSION,
} from "@harness-anything/kernel";
import { activateEmptyCanonicalGeneration, openSqliteEventStore } from "@harness-anything/storage";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import { openRepoCellProxy } from "../src/daemon-host/repo-cell-proxy.ts";
import { WRITER_IDLE_TIMEOUT_MS } from "../src/daemon-host/writer-supervisor.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type {
  RepoWriterCancelV1,
  RepoWriterCapabilityResultV1,
  RepoWriterControlV1,
  RepoWriterRequestV1,
} from "../src/daemon-host/repo-writer-protocol.ts";
import { createNodeRetirement } from "../src/daemon-host/fleet/node-retirement.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { serializeFleetFrame } from "../src/daemon-host/fleet/command-protocol.ts";
import { parseReplicationFrame, serializeReplicationFrame } from "../src/fleet-sync/fleet/protocol.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type {
  RepoCellApiContext,
  RepoCellBinding,
  RepoCellOperationalContext,
  Snapshot,
} from "../src/daemon-host/repo-cell-types.ts";
import { provisionPolicyTestRepository, revokeTestPolicyGroup, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { createRepoCellApi } from "../src/daemon-host/repo-cell-api.ts";
import {
  completionSettlement,
  completionStopped,
  failed,
  projectionReady,
} from "../src/daemon-host/repo-cell-settlement.ts";
import { renderEvidencePayload } from "@harness-anything/application/queries";
import { emptyCompletionContract } from "../../kernel/test/domain/completion.fixtures.ts";
import { compileRepoTaskPackage } from "@harness-anything/preset";
import { completeTask } from "../src/daemon-host/repo-cell-task-progress.ts";
import { nodeMaterializationStorage } from "../src/daemon-host/node-materialization-settings.ts";
import { makeRepoCellSettingsState } from "../src/daemon-host/repo-cell-settings-state.ts";
import { applyLocalAgentBinding } from "../src/daemon-host/runtime-spawn-agent.ts";
import { resolveRuntimeInstanceCandidates } from "../src/daemon-host/runtime-spawn-mission.ts";

{
  class ProxyMockWriter extends EventEmitter {
    readonly writes: RepoWriterRequestV1[] = [];
    readonly cancels: string[] = [];
    terminated = 0;
    posted = Promise.withResolvers<void>();
    readonly capabilities = new Map<string, PromiseWithResolvers<RepoWriterCapabilityResultV1>>();
    private readonly respondImmediately: boolean;

    constructor(respondImmediately: boolean) {
      super();
      this.respondImmediately = respondImmediately;
    }

    capability(capability: string, payload: unknown) {
      const callId = `call-${this.capabilities.size}`;
      const done = Promise.withResolvers<RepoWriterCapabilityResultV1>();
      this.capabilities.set(callId, done);
      this.emit("message", { schema: "harness-repo-writer-capability-call/v1", callId, capability, payload });
      return done.promise;
    }

    postMessage(
      message: RepoWriterRequestV1 | RepoWriterControlV1 | RepoWriterCancelV1 | RepoWriterCapabilityResultV1,
    ) {
      if (message.schema === "harness-repo-writer-capability-result/v1") {
        this.capabilities.get(message.callId)?.resolve(message);
        return;
      }
      if (message.schema === "harness-repo-writer-control/v1") {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          requestId: message.requestId,
          outcome: "ok",
          value: message.command === "hibernate" ? true : null,
        });
        return;
      }
      if (message.schema === "harness-repo-writer-cancel/v1") {
        this.cancels.push(message.requestId);
        return;
      }
      this.writes.push(message);
      this.posted.resolve();
      if (this.respondImmediately) {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          requestId: message.requestId,
          outcome: "ok",
          value: { outcome: "applied", opId: `op-${message.requestId}`, revision: 1 },
        });
      }
    }

    terminate() {
      this.terminated += 1;
      this.emit("exit", 0);
      return Promise.resolve(0);
    }

    unref() {}
  }

  function makeReadWorkerFactory() {
    return () => {
      const worker = new EventEmitter() as EventEmitter & {
        postMessage: (msg: unknown) => void;
        terminate: () => Promise<number>;
        unref: () => void;
      };
      worker.postMessage = () => {};
      worker.terminate = () => Promise.resolve(0);
      worker.unref = () => {};
      queueMicrotask(() => worker.emit("message", { kind: "ready" }));
      return worker as never;
    };
  }

  test("openRepoCellProxy cancels a wedged write via requestTimeoutMs and recovers subsequent writes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-timeout-"));
    mkdirSync(path.join(root, "harness"), { recursive: true });
    t.after(() => removeTempRepository(root));

    const writers: ProxyMockWriter[] = [];
    const input = {
      repoId: workspaceId("proxy-timeout"),
      rootDir: canonicalRoot(root),
      ownerId: "test",
    };
    const cell = await openRepoCellProxy(input, {
      requestTimeoutMs: 100,
      createReadWorker: makeReadWorkerFactory(),
      createWriterWorker: () => {
        const worker = new ProxyMockWriter(writers.length > 0);
        writers.push(worker);
        queueMicrotask(() => {
          worker.emit("message", {
            schema: "harness-repo-writer-status/v1",
            kind: "ready",
            stagedWriteSlot: false,
            status: { ...input, state: "attached", generation: writers.length, queueDepth: 0 },
          });
        });
        return worker as unknown as Worker;
      },
    });

    const binding = { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const };
    const wedged = cell.run({ kind: "task-amend", taskId: "task-1", patches: [] }, binding);
    await writers[0]!.posted.promise;

    // Advance to requestTimeoutMs (100ms) -> triggers cancelSlot + rollbackTimer (5000ms).
    t.mock.timers.tick(100);
    assert.equal(writers[0]!.cancels.length, 1);

    // Advance rollbackGraceMs (5000ms) -> terminates wedged worker and starts replacement.
    t.mock.timers.tick(5_000);
    await assert.rejects(wedged, { code: "writer_rollback_timeout" });
    assert.equal(writers[0]!.terminated, 1);

    const next = await cell.run({ kind: "task-amend", taskId: "task-1", patches: [] }, binding);
    assert.equal(next.outcome, "applied");
    assert.equal(writers.length, 2);
    await cell.close();
  });

  test("openRepoCellProxy default requestTimeoutMs bounds ordinary and staged in-slot writes without killing bulk imports/prep", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-default-timeout-"));
    mkdirSync(path.join(root, "harness"), { recursive: true });
    t.after(() => removeTempRepository(root));

    const writers: ProxyMockWriter[] = [];
    const input = {
      repoId: workspaceId("proxy-default-timeout"),
      rootDir: canonicalRoot(root),
      ownerId: "test",
      storage: {
        backend: "postgres" as const,
        connectionString: "postgres://test",
        authorityConnectionString: "postgres://test",
      },
    };
    const cell = await openRepoCellProxy(input, {
      createReadWorker: makeReadWorkerFactory(),
      createWriterWorker: () => {
        const worker = new ProxyMockWriter(false);
        writers.push(worker);
        queueMicrotask(() => {
          worker.emit("message", {
            schema: "harness-repo-writer-status/v1",
            kind: "ready",
            stagedWriteSlot: true,
            status: { ...input, state: "attached", generation: writers.length, queueDepth: 0 },
          });
        });
        return worker as unknown as Worker;
      },
    });

    const binding = { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const };

    // 1. Bulk/recovery actions (e.g. entity-import) are NOT cancelled at 60s.
    const bulk = cell.run({ kind: "entity-import", mode: "snapshot", source: "bundle.json" } as never, binding);
    await writers[0]!.posted.promise;
    t.mock.timers.tick(65_000);
    assert.equal(writers[0]!.cancels.length, 0, "bulk import must not be killed by default 60s timeout");
    writers[0]!.emit("message", {
      schema: "harness-repo-writer-receipt/v1",
      requestId: writers[0]!.writes[0]!.requestId,
      outcome: "ok",
      value: { outcome: "applied", opId: "op-bulk" },
    });
    assert.equal((await bulk).outcome, "applied");

    // 2. Staged long-prep (spawnCenterReview) is NOT killed during off-slot prep at 60s,
    //    but IS cancelled 60s after acquiring the exclusive write slot.
    writers[0]!.posted = Promise.withResolvers<void>();
    const review = cell.spawnCenterReview({ taskId: "task-1", executionId: "exec-1", dispatchKey: "k" }, binding);
    await writers[0]!.posted.promise;
    const reviewReqId = writers[0]!.writes[1]!.requestId;
    t.mock.timers.tick(70_000);
    assert.equal(writers[0]!.cancels.length, 0, "off-slot prep must not be killed by 60s request timeout");

    // Now enter activeWriteSlot -> 60s slotTimeoutMs begins.
    await writers[0]!.capability("acquireWriteSlot", { requestId: reviewReqId });
    t.mock.timers.tick(59_999);
    assert.equal(writers[0]!.cancels.length, 0);
    t.mock.timers.tick(1);
    assert.deepEqual(writers[0]!.cancels, [reviewReqId], "in-slot hang must trigger cancelSlot after 60s");
    t.mock.timers.tick(5_000);
    await assert.rejects(review, { code: "writer_rollback_timeout" });

    // 3. Ordinary write on the recovered worker IS bounded at 60s from dispatch.
    const ordinary = cell.run({ kind: "task-amend", taskId: "task-1", patches: [] }, binding);
    await writers[1]!.posted.promise;
    t.mock.timers.tick(60_000);
    assert.equal(writers[1]!.cancels.length, 1);
    await assert.rejects(ordinary, { code: "writer_request_timeout" });

    await cell.close();
  });

  test("listenFleetTls propagates connectionSignal to writerAuth and host writes on disconnect", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-write-signal-"));
    const stateRoot = path.join(root, "state");
    const keyFile = path.join(root, "tls.key");
    const certFile = path.join(root, "tls.crt");
    mkdirSync(stateRoot, { recursive: true });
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
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    const key = readFileSync(keyFile);
    const cert = readFileSync(certFile);
    const opened: {
      center?: Awaited<ReturnType<typeof listenFleetTls>>;
      socket?: ReturnType<typeof connect>;
    } = {};
    // Close the listener before deleting the tree. A separate after hook can run while the
    // TLS server is still open, and Windows then refuses the remove and leaves the process up.
    t.after(async () => {
      opened.socket?.destroy();
      await opened.center?.close();
      removeTempRepository(root);
    });

    const seenSignals: { readonly method: string; readonly signal: AbortSignal | undefined }[] = [];
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();

    const host = {
      replica: () => ({ ledgerCut: () => ({ revision: 1, headDigest: "sha256:head" }) }),
      pruneReplicationLog: async () => {},
      run: async (_repoId: string, action: { kind: string }, auth: { connectionSignal?: AbortSignal }) => {
        seenSignals.push({ method: `run:${action.kind}`, signal: auth.connectionSignal });
        entered.resolve();
        auth.connectionSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        await new Promise<void>(() => {});
        return { outcome: "applied", opId: "never" } as never;
      },
      read: async () => ({}) as never,
      awaitRuntimeSessions: async () => ({}) as never,
      runtimeIngress: async (_repoId: string, _action: unknown, auth: { connectionSignal?: AbortSignal }) => {
        seenSignals.push({ method: "runtimeIngress", signal: auth.connectionSignal });
        return {
          outcome: "applied",
          opId: "op-ingress",
          event: { schema: "agent-runtime-event/v1", type: "runtime_session_exited" },
        } as never;
      },
      settleMaterialization: async () => {},
      status: () => ({
        repos: [{ repoId: "fleet-repo", rootDir: root, state: "attached" as const, mode: "local" as const }],
      }),
      authorize: async () => ({ outcome: "allowed" as const }),
      readDispatchLifecycle: async () => ({ dispatches: [] }) as never,
      readNodeAutoClaimCandidates: async () => [],
      readNodeAutoDispatchCandidates: async () => [],
    };

    const center = (opened.center = await listenFleetTls({
      host: host as never,
      stateRoot,
      key,
      cert,
      writerId: "center-test",
      writerEpochLease: () => ({ repoId: "fleet-repo", epoch: 1, holderId: "center-test" }),
      authenticate: () => true,
      nodeOwner: () => "person-owner",
      verifyHuman: async (auth) => ({
        ...auth,
        oidcPrincipal: {
          personId: "person-owner",
          subject: "sub-owner",
          expiresAt: Date.now() + 60_000,
          accessToken: "human-token",
          provider: {} as never,
          authority: { url: "http://127.0.0.1:8080", realm: "harness", clientId: "harness-center" },
        },
      }),
    }));

    const socket = (opened.socket = connect({
      host: "127.0.0.1",
      port: center.port,
      ca: cert,
      servername: "localhost",
    }));
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    });

    // 1. Send hello frame.
    socket.write(
      serializeFleetFrame({
        schema: "fleet.session.hello/v1",
        messageId: "m-hello",
        protocolVersion: CONTRACT_VERSION_1_0,
        nodeId: "node-one",
        credential: "node-cred",
      }),
    );
    await new Promise<void>((resolve) => {
      socket.once("data", () => resolve());
    });

    // 2. Send fleet.runtime.event/v1 (short write) -> verifies runtimeIngress receives connectionSignal.
    socket.write(
      serializeFleetFrame({
        schema: "fleet.runtime.event/v1",
        messageId: "m-event",
        repoId: "fleet-repo",
        accessToken: "human-token",
        writerEpoch: 1,
        opId: "op-evt-1",
        eventType: "runtime_session_exited",
        payload: { runtimeSessionId: "rt-1", exitCode: 0 },
        result: null,
        dispatchContext: null,
      } as never),
    );
    await new Promise<void>((resolve) => {
      socket.once("data", () => resolve());
    });
    assert.equal(seenSignals[0]?.method, "runtimeIngress");
    assert.ok(seenSignals[0]?.signal instanceof AbortSignal);
    assert.equal(seenSignals[0]?.signal?.aborted, false);

    // 3. Send fleet.task.command/v1 (held write) -> destroy socket -> connectionSignal must abort immediately.
    socket.write(
      serializeFleetFrame({
        schema: "fleet.task.command/v1",
        messageId: "m-cmd",
        repoId: "fleet-repo",
        accessToken: "human-token",
        writerEpoch: 1,
        opId: "op-cmd-1",
        taskId: "task-1",
        action: { kind: "task-amend", taskId: "task-1", patches: [] },
        docChanges: null,
        mirrorBaseCut: null,
      } as never),
    );
    await entered.promise;
    assert.equal(seenSignals[1]?.method, "run:task-amend");
    assert.ok(seenSignals[1]?.signal instanceof AbortSignal);
    assert.equal(seenSignals[1]?.signal?.aborted, false);

    socket.destroy();
    await aborted.promise;
    assert.equal(seenSignals[1]?.signal?.aborted, true);
    void createNodeRetirement;
  });

  test("openRepoCellProxy catalog reads and reread use the read pool without waking a hibernated writer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-catalog-idle-"));
    mkdirSync(path.join(root, "harness"), { recursive: true });
    t.after(() => removeTempRepository(root));

    const writers: ProxyMockWriter[] = [];
    const readMethods: string[] = [];
    const input = {
      repoId: workspaceId("proxy-catalog-idle"),
      rootDir: canonicalRoot(root),
      ownerId: "test",
    };
    const cell = await openRepoCellProxy(input, {
      createReadWorker: () => {
        const worker = new EventEmitter() as EventEmitter & {
          postMessage: (msg: unknown) => void;
          terminate: () => Promise<number>;
          ref: () => void;
          unref: () => void;
        };
        worker.postMessage = (raw: unknown) => {
          const message = raw as {
            readonly schema?: string;
            readonly requestId?: string;
            readonly payload?: { readonly method?: string; readonly args?: readonly unknown[] };
          };
          if (message.schema !== "harness-repo-writer-request/v1" || !message.requestId) return;
          if (message.payload?.method === "closeReader") {
            worker.emit("message", {
              schema: "harness-repo-writer-receipt/v1",
              requestId: message.requestId,
              outcome: "ok",
              value: undefined,
            });
            return;
          }
          const readMethod = String(message.payload?.args?.[0] ?? message.payload?.method ?? "");
          readMethods.push(readMethod);
          worker.emit("message", {
            schema: "harness-repo-writer-receipt/v1",
            requestId: message.requestId,
            outcome: "ok",
            value: { schema: "settings-read/v1", ok: true, settings: INITIAL_SETTINGS_V1 },
          });
        };
        worker.terminate = () => Promise.resolve(0);
        worker.ref = () => {};
        worker.unref = () => {};
        queueMicrotask(() =>
          worker.emit("message", {
            schema: "harness-repo-writer-status/v1",
            kind: "attach-progress",
          }),
        );
        return worker as never;
      },
      createWriterWorker: () => {
        const worker = new ProxyMockWriter(true);
        writers.push(worker);
        queueMicrotask(() => {
          worker.emit("message", {
            schema: "harness-repo-writer-status/v1",
            kind: "ready",
            status: {
              repoId: input.repoId,
              rootDir: input.rootDir,
              mode: "local",
              state: "attached",
              generation: writers.length,
              queueDepth: 0,
              lastError: null,
              causeClass: null,
              recoveryMs: null,
              materialization: null,
            },
          });
        });
        return worker as unknown as Worker;
      },
    });
    t.after(() => cell.close());

    t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(writers[0]!.terminated, 1);
    assert.equal(writers.length, 1);

    const snapshot = await cell.catalog.snapshot();
    assert.ok(snapshot.presets.length > 0);
    const preset = await cell.catalog.preset({ presetId: snapshot.presets[0]!.id });
    assert.equal(preset.ok, true);
    const reread = await cell.catalog.reread({ expectedDigest: snapshot.catalogDigest });
    assert.equal(reread.ok, true);

    assert.equal(writers.length, 1, "catalog snapshot/preset/reread must not wake a hibernated writer");
    assert.ok(readMethods.includes("repo.settings.read"));

    // A subsequent real write wakes the writer on demand.
    await cell.run(
      { kind: "task-amend", taskId: "task-1", patches: [] },
      { actor: { principal: { personId: "test-person" }, executor: null }, source: "local" },
    );
    assert.equal(writers.length, 2);
  });

  test("listenFleetTls skips no-op pruneReplicationLog on idle keepalive ACKs until sequence advances", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-prune-dedupe-"));
    const stateRoot = path.join(root, "state");
    const repoId = "fleet-prune-repo";
    mkdirSync(path.join(root, "harness"), { recursive: true });
    mkdirSync(stateRoot, { recursive: true });

    activateEmptyCanonicalGeneration({ repoId, rootInput: root });
    const ledger = openSqliteEventStore({ repoId, rootInput: root });
    ledger.claimWriter({ repoId, holder: "center-test", epoch: 1 });
    ledger.appendCommand({
      fence: { repoId, holder: "center-test", epoch: 1 },
      events: [],
      rejectionCode: "seed",
      intent: { opId: "op-seed-1", intentDigest: `sha256:${"a".repeat(64)}`, summary: "seed-1" },
    });
    const initialPos = ledger.replicationPosition();
    assert.ok(initialPos.sequence >= 1);

    const keyFile = path.join(root, "tls.key");
    const certFile = path.join(root, "tls.crt");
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
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    const key = readFileSync(keyFile);
    const cert = readFileSync(certFile);
    const opened: {
      center?: Awaited<ReturnType<typeof listenFleetTls>>;
      socket?: ReturnType<typeof connect>;
    } = {};
    t.after(async () => {
      opened.socket?.destroy();
      await opened.center?.close();
      ledger.close();
      removeTempRepository(root);
    });

    const pruneCalls: number[] = [];
    let publishHint: ((hint: { readonly repoId: string; readonly headRevision: number }) => void) | undefined;
    const host = {
      replica: () => ({ ledgerCut: () => ({ revision: 0, headDigest: `sha256:${"0".repeat(64)}` }) }),
      pruneReplicationLog: async (_repoId: string, beforeSequence: number) => {
        pruneCalls.push(beforeSequence);
      },
      run: async () => ({ outcome: "applied", opId: "unused" }) as never,
      read: async () => ({}) as never,
      awaitRuntimeSessions: async () => ({}) as never,
      runtimeIngress: async () => ({}) as never,
      settleMaterialization: async () => {},
      status: () => ({
        repos: [{ repoId, rootDir: root, state: "attached" as const, mode: "local" as const }],
      }),
      authorize: async () => ({ outcome: "allowed" as const }),
      readDispatchLifecycle: async () => ({ dispatches: [] }) as never,
      readNodeAutoClaimCandidates: async () => [],
      readNodeAutoDispatchCandidates: async () => [],
    };

    const center = (opened.center = await listenFleetTls({
      host: host as never,
      stateRoot,
      key,
      cert,
      authenticate: () => true,
      nodeOwner: () => "person-owner",
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      verifyHuman: async (auth) => ({
        ...auth,
        oidcPrincipal: {
          personId: "person-owner",
          subject: "sub-owner",
          expiresAt: Date.now() + 60_000,
          accessToken: "tok",
          provider: {} as never,
          authority: { url: "http://127.0.0.1:8080", realm: "harness", clientId: "harness-center" },
        },
      }),
      replicationKeepaliveMs: 40,
      subscribeReplicationHints: (listener) => {
        publishHint = listener;
        return () => {
          publishHint = undefined;
        };
      },
    }));

    const socket = (opened.socket = connect({
      host: "127.0.0.1",
      port: center.port,
      ca: cert,
      servername: "localhost",
    }));
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    });

    const lines: string[] = [];
    const waiters: Array<(line: string) => void> = [];
    socket.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else lines.push(line);
      }
    });
    const nextLine = () =>
      lines.length > 0
        ? Promise.resolve(lines.shift()!)
        : Promise.race([
            new Promise<string>((resolve) => waiters.push(resolve)),
            closed.then(() => {
              throw new Error("Replication socket closed before next frame");
            }),
          ]);

    socket.write(
      serializeFleetFrame({
        schema: "fleet.session.hello/v1",
        messageId: "m-hello",
        protocolVersion: CONTRACT_VERSION_1_0,
        nodeId: "edge-prune",
        credential: "node-cred",
        accessToken: "tok",
      }),
    );
    await nextLine();

    socket.write(
      serializeReplicationFrame({
        type: "replica.start",
        repoId,
        position: initialPos,
        edgeBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      }),
    );
    const accepted = parseReplicationFrame(await nextLine());
    assert.equal(accepted.type, "replica.accept");

    // Initial catch-up progress + 2 idle keepalive progress frames at the same sequence.
    for (let round = 0; round < 3; round++) {
      const frame = parseReplicationFrame(await nextLine());
      assert.equal(frame.type, "replica.progress");
      assert.equal(frame.head.sequence, initialPos.sequence);
      socket.write(
        serializeReplicationFrame({
          type: "replica.ack",
          durable: frame.head,
          applied: frame.head,
        }),
      );
    }
    // Wait for one more keepalive progress so round 2's ACK has finished server-side retention.advance.
    const keepaliveConfirm = parseReplicationFrame(await nextLine());
    assert.equal(keepaliveConfirm.type, "replica.progress");
    assert.deepEqual(
      pruneCalls,
      [initialPos.sequence],
      "idle keepalive ACKs at an unchanged sequence must not invoke pruneReplicationLog repeatedly",
    );
    socket.write(
      serializeReplicationFrame({
        type: "replica.ack",
        durable: keepaliveConfirm.head,
        applied: keepaliveConfirm.head,
      }),
    );

    // Append a real commit so replication sequence advances -> pruneReplicationLog must run again.
    ledger.appendCommand({
      fence: { repoId, holder: "center-test", epoch: 1 },
      events: [],
      rejectionCode: "seed",
      intent: { opId: "op-seed-2", intentDigest: `sha256:${"b".repeat(64)}`, summary: "seed-2" },
    });
    const nextSeq = ledger.replicationPosition().sequence;
    assert.ok(nextSeq > initialPos.sequence);
    publishHint?.({ repoId, headRevision: 0 });

    let advancedHead: typeof initialPos;
    for (;;) {
      const frame = parseReplicationFrame(await nextLine());
      if (frame.type === "replica.progress" && frame.head.sequence === nextSeq) {
        advancedHead = frame.head;
        break;
      }
      if (frame.type === "replica.progress") {
        socket.write(serializeReplicationFrame({ type: "replica.ack", durable: frame.head, applied: frame.head }));
      }
    }
    socket.write(serializeReplicationFrame({ type: "replica.ack", durable: advancedHead, applied: advancedHead }));
    // Wait for the next keepalive progress to guarantee the new-sequence ACK retention.advance completed.
    const afterAdvance = parseReplicationFrame(await nextLine());
    assert.equal(afterAdvance.type, "replica.progress");
    assert.equal(afterAdvance.head.sequence, nextSeq);
    assert.deepEqual(
      pruneCalls,
      [initialPos.sequence, nextSeq],
      "advancing sequence must invoke pruneReplicationLog with the new floor",
    );
  });

  test("auto-dispatch caches before read-pool selection, authenticates every hit and follows writer cuts", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-poll-"));
    mkdirSync(path.join(root, "harness"));
    t.after(() => removeTempRepository(root));
    let nowMs = Date.parse("2026-12-15T12:00:00Z"),
      revision = 1,
      generation = 1,
      scans = 0,
      bindings = 0;
    const now = () => new Date(nowMs).toISOString();
    const input = { repoId: workspaceId("proxy-poll"), rootDir: canonicalRoot(root), ownerId: "test", now };
    const writer = new ProxyMockWriter(true);
    const publish = (overrides: Record<string, unknown> = {}, kind = "status") =>
      writer.emit("message", {
        schema: "harness-repo-writer-status/v1",
        kind,
        status: {
          ...input,
          mode: "local",
          state: "attached",
          queueDepth: 0,
          generation,
          projectionReadable: true,
          ledgerRevision: revision,
          projectionWatermark: revision,
          ...overrides,
        },
      });
    let beforeReply: (() => void) | undefined;
    const cell = await openRepoCellProxy(input, {
      createWriterWorker: () => {
        queueMicrotask(() => publish({}, "ready"));
        return writer as unknown as Worker;
      },
      createReadWorker: () => {
        const worker = Object.assign(new EventEmitter(), {
          ref() {},
          unref() {},
          terminate: async () => 0,
          postMessage(message: RepoWriterRequestV1) {
            const method = (message.payload as { method: string }).method;
            let value: unknown;
            if (method === "readNodeAutoDispatchCandidates") {
              scans++;
              value = {
                candidates: revision === 1 ? [] : [{ taskId: "task_" + revision }],
                revision,
                expiresAtMs: nowMs + 60_000,
              };
              beforeReply?.();
            } else assert.equal(method, "closeReader");
            worker.emit("message", {
              schema: "harness-repo-writer-receipt/v1",
              requestId: message.requestId,
              outcome: "ok",
              value,
            });
          },
        });
        queueMicrotask(() =>
          worker.emit("message", { schema: "harness-repo-writer-status/v1", kind: "attach-progress" }),
        );
        return worker as unknown as Worker;
      },
    });
    t.after(() => cell.close());
    const nodePrincipal = { nodeId: "edge", personId: "owner" };
    const auth = { transportKind: "fleet-tls" as const, nodePrincipal };
    let owner = "owner";
    const api = createDaemonHostRepositoryApi({
      cells: new Map([[input.repoId, cell]]),
      binding: async () => {
        bindings++;
        return { actor: { principal: { personId: owner }, executor: null }, source: { kind: "node", nodeId: "edge" } };
      },
      now,
      hostCodedError,
    } as unknown as DaemonHostApiContext);
    const read = () => api.readNodeAutoDispatchCandidates(input.repoId, auth);
    const cold = await read();
    nowMs += 10_000;
    await read();
    nowMs += 10_001;
    await read();
    assert.equal(scans, 1);
    assert.deepEqual(cold.candidates, []);
    assert.equal(bindings, 3);
    owner = "other";
    await assert.rejects(read(), { code: "authentication_required" });
    await assert.rejects(api.readNodeAutoDispatchCandidates(input.repoId, { transportKind: "unix-socket" }), {
      code: "authentication_required",
    });
    assert.equal(scans, 1);
    owner = "owner";
    await cell.readNodeAutoDispatchCandidates!({ kind: "center-review-fallback" });
    await cell.readNodeAutoDispatchCandidates!({ kind: "node", nodeId: "edge-two" });
    assert.equal(scans, 3);
    nowMs += 39_999;
    await read();
    assert.equal(scans, 4, "TTL is absolute, not renewed by hits");

    revision++;
    publish();
    assert.deepEqual((await read()).candidates, [{ taskId: "task_2" }]);
    assert.equal(scans, 5);
    generation++;
    publish();
    await read();
    assert.equal(scans, 6);
    for (const status of [{ projectionWatermark: 1 }, { ledgerRevision: undefined }, { projectionReadable: false }]) {
      publish(status);
      await read();
      await read();
    }
    assert.equal(scans, 12);
    revision++;
    publish();
    beforeReply = () => {
      revision++;
      publish();
    };
    await read();
    beforeReply = undefined;
    assert.deepEqual((await read()).candidates, [{ taskId: "task_4" }]);
    assert.equal(scans, 14, "a completion racing a commit cannot populate the next cut");
    for (let index = 0; index < 64; index++)
      await cell.readNodeAutoDispatchCandidates!({ kind: "node", nodeId: "busy-" + index });
    await read();
    assert.equal(scans, 79, "the 65th loaded node evicts the oldest entry");
    await cell.readNodeAutoDispatchCandidates!({ kind: "node", nodeId: "busy-63" });
    assert.equal(scans, 79, "a recently used node stays warm");
    nowMs--;
    await read();
    assert.equal(scans, 80, "a backward clock step cannot extend a hit");
  });
}

// --- Consolidated from repo-cell-delegated-executor.test.ts ---
{
  provisionPolicyTestRepository("repository");
  const root = mkdtempSync(path.join(tmpdir(), "ha-delegated-executor-"));
  after(() => removeTempRepository(root));

  const now = "2026-09-19T12:00:00.000Z";
  const ownedTaskId = "task-delegation-owned",
    targetTaskId = "task-delegation-target",
    ownedExecutionId = "exec-delegation-owned",
    runtimeSessionId = "delegation-runtime",
    issuerPersonId = "person_zeyu",
    delegatedExecutor = { kind: "agent", id: `runtime-session:${runtimeSessionId}` } as const,
    delegatedActor = {
      principal: { personId: issuerPersonId },
      executor: delegatedExecutor,
    } as const;
  const runtimeSession: RuntimeSession = {
    runtimeSessionId,
    instanceId: "runtime-instance",
    installationId: "runtime-installation",
    kindId: "codex",
    definitionSnapshotRef: "sha256:runtime-definition",
    providerSessionId: "provider-session",
    transcriptRef: "transcript:provider-session",
    launchGeneration: 1,
    liveness: "live",
    attachable: true,
    taskBindings: [
      {
        taskId: ownedTaskId,
        executionId: ownedExecutionId,
        providerSessionId: "provider-session",
        transcriptRef: "transcript:provider-session",
        boundAt: now,
      },
    ],
    outcome: null,
    exitCode: null,
    resultRef: null,
    lastObservedAt: now,
  };
  const ownedLease: LeaseV1 = {
    schema: "lease/v1",
    taskId: ownedTaskId,
    executionId: ownedExecutionId,
    actor: delegatedActor,
    source: "local",
    phase: "held",
    expiresAt: "2026-09-19T13:00:00.000Z",
    ttlMs: 3_600_000,
    version: 1,
  };
  const delegatedAction = {
    kind: "task-amend",
    taskId: targetTaskId,
    patches: [{ field: "title", value: "Delegated ledger operations" }],
    executor: delegatedExecutor,
  } as const;

  function token(overrides: Partial<DelegatedExecutionToken> = {}): DelegatedExecutionToken {
    return {
      schema: "delegated-execution-token/v1",
      tokenId: "det_ledger_ops_1",
      issuer: { personId: issuerPersonId },
      delegate: { runtimeSessionId },
      allowedActions: ["task-amend"],
      issuedAt: "2026-09-19T11:00:00.000Z",
      expiresAt: "2026-09-19T13:00:00.000Z",
      revokedAt: null,
      ...overrides,
    };
  }

  function bindingFor(principalPersonId = issuerPersonId): RepoCellBinding {
    return withPolicyGroup(
      {
        actor: { principal: { personId: principalPersonId }, executor: null },
        source: "local" as const,
        authorizationBindingMode: "declared" as const,
      },
      "admin",
    );
  }

  test("a delegated executor claim crosses task bindings through a valid token", async () => {
    const context = contextFor([token()]);
    const receipt = await createRepoCellApi(context).run(delegatedAction, bindingFor());

    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.deepEqual(context.observedActor, delegatedActor);
    const decision = receipt.authorizationDecision as unknown as {
      readonly outcome?: string;
      readonly bindingsUsed?: readonly Readonly<Record<string, unknown>>[];
    };
    assert.equal(decision?.outcome, "allowed");
    assert.deepEqual(
      decision?.bindingsUsed?.find((binding) => binding.proof === "delegated-execution-token"),
      {
        proof: "delegated-execution-token",
        tokenId: "det_ledger_ops_1",
        issuerPersonId,
        runtimeSessionId,
      },
    );
  });

  test("the delegated claim still requires the issuer's Keycloak permission", async () => {
    const context = contextFor([token()]),
      binding = bindingFor();
    assert.equal((await createRepoCellApi(context).run(delegatedAction, binding)).outcome, "applied");
    revokeTestPolicyGroup(issuerPersonId, "admin");
    const denied = await createRepoCellApi(context).run(delegatedAction, binding);
    assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
    assert.equal(denied.code, "authorization_denied");
  });

  test("an agent holds exactly the issuer's permission intersected with the token allowlist", async () => {
    for (const permitted of [true, false])
      for (const covers of [true, false]) {
        const context = contextFor([token({ allowedActions: [covers ? "task-amend" : "task-annotate"] })]),
          binding = bindingFor();
        if (!permitted) revokeTestPolicyGroup(issuerPersonId, "admin");
        const receipt = await createRepoCellApi(context).run(delegatedAction, binding);
        assert.equal(receipt.outcome, permitted && covers ? "applied" : "op_rejected", JSON.stringify(receipt));
        assert.equal(
          receipt.code,
          !covers ? "executor_binding_invalid" : !permitted ? "authorization_denied" : undefined,
        );
        assert.deepEqual(context.observedActor, permitted && covers ? delegatedActor : null);
      }
  });

  test("another signed-in principal cannot borrow an issuer's private delegation", async () => {
    const context = contextFor([token()]);
    const receipt = await createRepoCellApi(context).run(delegatedAction, bindingFor("person_operator"));
    assert.equal(receipt.code, "executor_binding_invalid");
    assert.equal(context.observedActor, null);
  });

  test("a claim without any covering token keeps the executor binding rejection", async () => {
    const receipt = await createRepoCellApi(contextFor([])).run(delegatedAction, bindingFor());

    assert.equal(receipt.outcome, "op_rejected");
    assert.equal(receipt.code, "executor_binding_invalid");
    assert.match(
      String(receipt.diagnostic?.expectation),
      new RegExp(
        `No DelegatedExecutionToken is issued to RuntimeSession ${runtimeSessionId}.*` +
          `ha people delegate --runtime-session-id ${runtimeSessionId} --action task-amend`,
        "u",
      ),
    );
  });

  test("a token pinned to another RuntimeSession does not cover this session's claim", async () => {
    const foreign = [token({ delegate: { runtimeSessionId: "other-runtime" } })],
      receipt = await createRepoCellApi(contextFor(foreign)).run(delegatedAction, bindingFor());

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.match(String(receipt.diagnostic?.expectation), /No DelegatedExecutionToken is issued/u);
  });

  test("an expired token is rejected with its expiry in the diagnostic", async () => {
    const expired = [token({ expiresAt: "2026-09-19T11:30:00.000Z" })],
      receipt = await createRepoCellApi(contextFor(expired)).run(delegatedAction, bindingFor());

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.match(String(receipt.diagnostic?.expectation), /det_ledger_ops_1.*expired at 2026-09-19T11:30:00\.000Z/u);
  });

  test("a revoked token is rejected even when it has not expired", async () => {
    const revoked = [token({ revokedAt: "2026-09-19T11:30:00.000Z" })],
      context = contextFor(revoked),
      receipt = await createRepoCellApi(context).run(delegatedAction, bindingFor());

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.match(String(receipt.diagnostic?.expectation), /det_ledger_ops_1.*revoked at 2026-09-19T11:30:00\.000Z/u);
    assert.equal(context.observedActor, null);
  });

  test("an Action outside the delegated set names the missing Action", async () => {
    const narrow = [token({ allowedActions: ["task-annotate"] })],
      receipt = await createRepoCellApi(contextFor(narrow)).run(delegatedAction, bindingFor());

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.match(String(receipt.diagnostic?.expectation), /det_ledger_ops_1.*does not allow task-amend/u);
  });

  test("revocation observed at the writer cut rejects the queued write after it", async () => {
    const context = contextFor([token()]),
      api = createRepoCellApi(context),
      before = await api.run(delegatedAction, bindingFor());
    assert.equal(before.outcome, "applied", JSON.stringify(before));

    context.setDelegations([token({ revokedAt: now })]);
    const after = await api.run(delegatedAction, bindingFor());
    assert.equal(after.outcome, "op_rejected");
    assert.equal(after.code, "executor_binding_invalid");
    assert.match(String(after.diagnostic?.expectation), /revoked at/u);
  });

  test("a delegated claim still requires the claimed RuntimeSession to exist", async () => {
    const receipt = await createRepoCellApi(contextFor([token()], { session: null })).run(
      delegatedAction,
      bindingFor(),
    );

    assert.equal(receipt.code, "executor_binding_invalid");
    assert.match(String(receipt.rejectionExplanation), /not canonically bound/u);
  });

  function contextFor(
    tokens: readonly DelegatedExecutionToken[],
    options: { readonly session?: RuntimeSession | null } = {},
  ): RepoCellApiContext & {
    readonly observedActor: RepoCellBinding["actor"] | null;
    readonly tailAssignments: number;
    readonly setDelegations: (tokens: readonly DelegatedExecutionToken[]) => void;
  } {
    const userRoot = mkdtempSync(path.join(root, "case-"));
    mkdirSync(path.join(userRoot, "execution-delegations"));
    const setDelegations = (current: readonly DelegatedExecutionToken[]) =>
      writeFileSync(
        path.join(userRoot, "execution-delegations/repository.json"),
        JSON.stringify({
          schema: "execution-delegations/v1",
          repoId: "repository",
          operations: {},
          records: current.map((token) => ({
            token,
            repoId: "repository",
            source: "local",
            issuedByOperationId: "issue-fixture",
          })),
        }),
        { mode: 0o600 },
      );
    setDelegations(tokens);
    let currentTail: Promise<void> = Promise.resolve(),
      tailAssignments = 0;
    const activeWriter = { workspaceId: "repository", generation: 1, ownerId: "daemon" },
      session = options.session === undefined ? runtimeSession : options.session,
      fixture = {
        // Pre-queue reads resolve gate requirements from settings; this fixture declares no gates or workflows.
        extracted: {
          settings: {
            read: () => ({}),
            readRepository: () => ({ gates: [] }),
          },
        },
        mode: "local",
        fleetRoster: null,
        input: { repoId: "repository", runtimeDaemonRoute: { userRoot, daemonId: "fixture", endpoint: "fixture" } },
        setDelegations,
        rejected: (opId: string, code: string, nextAction: string) => ({
          outcome: "op_rejected",
          opId,
          code,
          nextAction,
        }),
        operationId: () => "op-delegated-executor",
        failed,
        fatalCellError: () => false,
        errorOperationId: () => null,
        cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
        requiredCellText: (value: unknown) => String(value),
        dispatchRead: () => null,
        state: "attached",
        attemptRecovery: async () => undefined,
        causeClass: null,
        latched: () => "latched",
        latchWith: () => undefined,
        queueDepth: 0,
        // The shared append tracker: every queued write records itself here, so the fixture keeps one.
        writeQueue: { waiting: [], nowMs: () => 0 },
        get tail() {
          return currentTail;
        },
        set tail(value: Promise<void>) {
          currentTail = value;
          tailAssignments += 1;
        },
        get tailAssignments() {
          return tailAssignments;
        },
        activeWriter,
        writerToken: bindWriterGenerationToken(activeWriter),
        activeWriterEpochFence: null,
        activeWriterEpochFenceDescriptor: null,
        withLayoutAdvisory: <T>(value: T) => value,
        withHumanSummary: <T>(value: T) => value,
        lastError: null,
        recoveryUncertain: false,
        recoveryProbe: { clear: () => undefined },
        replica: { kick: () => undefined },
        rootDir: "/repository",
        store: {
          readHead: () => ({ revision: 2 }),
          readCommandOutcome: () => ({
            opId: "op-delegated-executor",
            status: "accepted_durable",
            firstRevision: 3,
            lastRevision: 3,
            recordedAt: now,
            memberOpIds: ["op-delegated-executor"],
          }),
          readEvent: (opId: string) =>
            opId === "issue-fixture"
              ? {
                  schema: "execution-delegation-event/v1",
                  actor: { principal: { personId: issuerPersonId }, executor: null },
                  source: "local",
                  payload: { operation: "issue", tokenId: "det_ledger_ops_1" },
                }
              : { opId: "op-delegated-executor" },
          publication: () => ({
            commitSha: null,
            cut: { repoId: "repository", revision: 3, headDigest: "sha256:fixture" },
          }),
          ledgerMetadata: () => ({ repoId: "repository", generation: 1, revision: 3, storage: "sqlite" }),
          followerStatus: () => ({
            git: { status: "pending", cut: null, commitSha: null },
            worktree: { status: "pending", cut: null, commitSha: null },
          }),
        },
        projection: {
          read: (candidateTaskId: string) => ({
            packagePath: `tasks/${candidateTaskId}-package`,
            snapshot: {
              task: { taskId: candidateTaskId, iteration: 1, completionGateIds: [] },
              executions: [{ iteration: 1, executionId: ownedExecutionId, submission: { commitSha: null } }],
            },
          }),
          readTaskCompletion: () => null,
          readDocumentMetadata: () => ({ status: "ready", watermark: 3, sourceRevision: 3, document: null }),
          readRuntimeSession: () => session,
          currentLease: () => ownedLease,
          readCut: () => ({ status: "ready", watermark: 3, sourceRevision: 3 }),
        },
        now: () => now,
        executeAction: (_action: unknown, verified: RepoCellBinding) => {
          fixture.observedActor = verified.actor;
          return Promise.resolve({
            outcome: "applied",
            opId: "op-delegated-executor",
            revision: 3,
            evidence: "{}",
            visibility: "center",
            proof: {
              committedRevision: 3,
              appliedCut: 3,
              durable: true,
              canonicalVisible: true,
              worktreeVisible: null,
            },
          });
        },
        runtimeSpawner: {
          spawn: () => Promise.resolve({ ok: true }),
        },
        observedActor: null as RepoCellBinding["actor"] | null,
      };
    return fixture as unknown as RepoCellApiContext & {
      readonly observedActor: RepoCellBinding["actor"] | null;
      readonly tailAssignments: number;
      readonly setDelegations: (tokens: readonly DelegatedExecutionToken[]) => void;
    };
  }
}

// --- Consolidated from repo-cell-evidence.test.ts ---
{
  test("renderEvidencePayload renders expected-version on agent and squad inspection receipts", () => {
    const agentInspection = {
      schema: "agent-inspection/v1",
      workspaceRevision: 188386,
      hostAccess: "operator",
      hostAccessSource: "default",
      agent: { id: "terra", name: "Terra" },
      status: "ready",
      watermark: 198646,
      sourceRevision: 198646,
    };
    const renderedAgent = renderEvidencePayload(agentInspection);
    assert.match(renderedAgent, /expected-version=188386/u);
    assert.match(renderedAgent, /schema=agent-inspection\/v1 {2}expected-version=188386 {2}workspaceRevision=188386/u);
    assert.match(renderedAgent, /hostAccess=operator/u);
    assert.match(renderedAgent, /hostAccessSource=default/u);

    const squadInspection = {
      schema: "squad-inspection/v1",
      workspaceRevision: 185782,
      squad: { id: "debug-squad", name: "Debug Squad" },
      status: "ready",
      watermark: 198657,
      sourceRevision: 198657,
    };
    const renderedSquad = renderEvidencePayload(squadInspection);
    assert.match(renderedSquad, /expected-version=185782/u);
    assert.match(renderedSquad, /schema=squad-inspection\/v1 {2}expected-version=185782 {2}workspaceRevision=185782/u);

    const otherPayload = {
      schema: "other-entity/v1",
      workspaceRevision: 42,
      status: "ready",
    };
    const renderedOther = renderEvidencePayload(otherPayload);
    assert.doesNotMatch(renderedOther, /expected-version/u);
  });
}

// --- Consolidated from repo-cell-task-progress-evidence.test.ts ---
{
  const actor = { principal: { personId: "owner" }, executor: null } as const;
  const binding = { actor, source: "local" } as RepoCellBinding;
  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    }).trim();
  }
  function init(root: string): string {
    mkdirSync(root, { recursive: true });
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    git(root, "commit", "--allow-empty", "-qm", `initial ${path.basename(root)}`);
    return git(root, "rev-parse", "HEAD");
  }
  const publicRoot = mkdtempSync(path.join(tmpdir(), "ha-public-evidence-"));
  const publicSha = init(publicRoot);
  after(() => removeTempRepository(publicRoot));
  function execution(commitSha: string, deliverables: string[] = []): Snapshot["executions"][number] {
    const current = {
      schema: "execution/v1",
      executionId: "execution",
      taskId: "task",
      nodeId: "implementation",
      iteration: 0,
      state: "submitted",
      actor,
      claimedAt: "2026-09-12T00:00:00.000Z",
      submittedAt: "2026-09-12T00:01:00.000Z",
      closedAt: null,
      gateRuns: [],
      submission: {
        completionClaim: "Done",
        commitSha,
        deliverables,
        outputs: ["Deleted-Production-Paths: old.ts"],
        verificationNotes: ["Tests passed"],
        knownGaps: [],
        residualRisks: [],
        evidenceRefs: [],
        completionContract: emptyCompletionContract,
      },
    } as Snapshot["executions"][number];
    return current;
  }

  function fixture(rootDir: string, submitted: Snapshot["executions"][number]) {
    const snapshot = {
        revision: 1,
        task: { iteration: submitted.iteration, completionGateIds: [] },
        executions: [submitted],
        gateWitnesses: [],
      } as unknown as Snapshot,
      read = { snapshot, packagePath: "harness/tasks/task", status: "ready", watermark: 1, sourceRevision: 1 },
      calls: unknown[] = [],
      cell = {
        rootDir,
        projectionReady,
        projection: {},
        service: { read: async () => read },
        lifecycleAction: async (action: unknown) => {
          calls.push(action);
          return { outcome: "applied", opId: "reconcile" };
        },
      } as unknown as RepoCellOperationalContext;
    return { cell, snapshot, calls };
  }

  test("complete needs no code/doc step: the retired gate is out of the completion path", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-complete-reconcile-"));
    try {
      init(root);
      mkdirSync(path.join(root, "packages/daemon/src"), { recursive: true });
      writeFileSync(path.join(root, "packages/daemon/src/live.ts"), "export {};\n");
      git(root, "add", ".");
      git(root, "commit", "-qm", "deliverable");
      const sha = git(root, "rev-parse", "HEAD"),
        deliverables = ["packages/daemon/src/live.ts"],
        submitted = execution(sha, deliverables),
        pinned = submissionDigest(submitted.submission!),
        review = {
          schema: "review/v1",
          reviewId: "review-complete",
          taskId: "task",
          executionId: "execution",
          verdict: "approved",
          actor,
          capabilityRef: "default@5",
          reason: "Approved.",
          evidenceChecked: ["tests"],
          commitSha: sha,
          iteration: 0,
          contentDigest: `sha256:${"1".repeat(64)}`,
          submissionDigest: pinned,
          reviewedAt: "2026-09-12T00:02:00.000Z",
        } as Snapshot["reviews"][number],
        settings = readSettingsFacet(""),
        packagePath = "tasks/task-complete-reconcile",
        presetSnapshotDigest = compileRepoTaskPackage({
          rootDir: root,
          settings,
          taskId: "task",
          action: { kind: "task-create", title: "Complete Reconcile Criterion" },
        }).snapshot.digest,
        // A historical task still naming the retired gate in completionGateIds must not change the
        // outcome: the gate is dropped when the contract is resolved.
        snapshot = {
          revision: 1,
          task: {
            taskId: "task",
            status: "in_review",
            currentNode: "review",
            iteration: 0,
            completionGateIds: ["code-doc-reconciliation"],
            createdBy: actor,
            taskClass: "standard",
            presetSnapshotDigest,
          },
          executions: [submitted],
          reviews: [review],
          consents: [
            {
              schema: "review-consent/v1",
              consentId: "consent-complete",
              taskId: "task",
              executionId: "execution",
              reviewId: "review-complete",
              reviewDigest: reviewDigest(review),
              contentDigest: review.contentDigest,
              submissionDigest: pinned,
              actor,
              source: "local",
              consentedAt: "2026-09-12T00:03:00.000Z",
            },
          ],
          gateWitnesses: [],
          lease: null,
          decisionRelations: [],
        } as unknown as Snapshot,
        read = { snapshot, packagePath, status: "ready", watermark: 2, sourceRevision: 2 },
        calls: unknown[] = [],
        checks = { preparation: 0, service: 0, completed: 0 },
        readiness = {
          closeout: "ready",
          closeoutPath: `${packagePath}/closeout.md`,
          eligibleDirtyPaths: [],
          projectionStatus: "ready",
          closeoutGates: { review: false, consent: false, factDisposition: false },
        },
        cell = {
          rootDir: root,
          projectionReady,
          input: { repoId: "repo" },
          settings: { read: () => settings, readRepository: () => settings },
          requiredCellText: (value: string) => value,
          operationId: () => "facade-op",
          store: { readContentBlob: () => null, publication: () => "published" },
          completeRetryCommand: () => "ha task complete task",
          completionContext: () => {
            checks.preparation++;
            return readiness;
          },
          completionStopped,
          completionSettlement,
          lifecycleReceipt: () => ({ outcome: "applied", opId: "completed-op" }),
          receiptProof: () => ({ durable: true, canonicalVisible: true, worktreeVisible: true }),
          completionApplied: (value: unknown, _snapshot: unknown, _execution: unknown, steps: unknown[]) => ({
            ...(value as Record<string, unknown>),
            steps,
          }),
          service: {
            read: async () => {
              checks.service++;
              return read;
            },
          },
          projection: {
            read: () => read,
            getEntity: () => null,
            readTaskChildCounts: () => ({}),
            readTaskCompletion: () => {
              checks.completed++;
              return null;
            },
            readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
            readRelationQuery: (query: { readonly relationType?: string }) =>
              query.relationType === "produces"
                ? { rows: [{ targetRef: "fact/one", state: "active" }], status: "ready" }
                : { rows: [], status: "ready" },
            readDecisions: () => ({ decisions: [], status: "ready" }),
            readDocument: (target: string) => ({
              watermark: 2,
              sourceRevision: 2,
              document: {
                path: target,
                blobSha256: "0".repeat(64),
                body: target.endsWith("task-contract.json")
                  ? JSON.stringify({
                      title: "Complete Reconcile Criterion",
                      documents: [
                        {
                          slot: "task.closeout",
                          path: "closeout.md",
                          templateRef: "template://planning/closeout@1",
                          locale: "en-US",
                        },
                      ],
                    })
                  : "## Summary\nDone.\n## Verification\nVerified.\n## Residual Risk\nNone.\n" +
                    "## Same Mechanism Elsewhere\nChecked.\n",
              },
            }),
          },
          cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
          lifecycleAction: async (action: unknown) => {
            calls.push(action);
            return { outcome: "applied", opId: "completed-op" };
          },
        } as unknown as RepoCellOperationalContext,
        action = { kind: "task-complete", taskId: "task", executionId: "execution" };
      const receipt = (await completeTask(cell, action, {
        ...binding,
        authorizationDecision: { outcome: "allowed" },
      } as RepoCellBinding)) as unknown as Record<string, unknown>;
      // No reconcile action is issued on the task's behalf, and completion is not stopped on a
      // witness that no longer exists.
      assert.deepEqual(checks, { preparation: 1, service: 1, completed: 1 });
      assert.deepEqual(calls, [{ kind: "task-complete", taskId: "task", executionId: "execution" }]);
      assert.notEqual(receipt.code, "code_doc_missing");
      assert.notEqual(receipt.outcome, "op_rejected");
    } finally {
      removeTempRepository(root);
    }
  });

  test("replayed complete retries archiveOnComplete through the regular archive action; baseline and archived tasks skip it", async () => {
    const setup = (overrides: Record<string, unknown>, archiveTasks: RepoCellOperationalContext["archiveTasks"]) => {
      const current = execution(publicSha),
        prepared = fixture(publicRoot, current);
      Object.assign(prepared.snapshot.task!, { taskId: "task", status: "done", createdBy: actor, ...overrides });
      const read = {
        snapshot: prepared.snapshot,
        packagePath: "harness/tasks/task",
        status: "ready",
        watermark: 2,
        sourceRevision: 2,
      };
      Object.assign(prepared.cell, {
        input: { repoId: "repo" },
        requiredCellText: (value: string) => value,
        service: { read: async () => read },
        operationId: () => "retry-operation",
        store: { readContentBlob: () => null, publication: () => "published" },
        publicPublication: (value: unknown) => value,
        lifecycleReceipt: () => ({ outcome: "applied", opId: "completed-original" }),
        receiptProof: () => ({ durable: true, canonicalVisible: true, worktreeVisible: true }),
        completionApplied: (value: unknown, _snapshot: unknown, _execution: unknown, steps: unknown[]) => ({
          ...(value as Record<string, unknown>),
          steps,
        }),
        archiveTasks,
      });
      Object.assign(prepared.cell.projection, {
        read: () => read,
        getEntity: () => null,
        readTaskChildCounts: () => ({}),
        readTaskCompletion: () => ({ opId: "completed-original" }),
        readRelationQuery: () => ({ rows: [], status: "ready" }),
        readDocument: (target: string) => ({
          watermark: 2,
          sourceRevision: 2,
          document: {
            body: target.endsWith("task-contract.json")
              ? JSON.stringify({
                  documents: [
                    {
                      slot: "task.closeout",
                      path: "closeout.md",
                      templateRef: "template://planning/closeout@1",
                      locale: "en-US",
                    },
                  ],
                })
              : "## Summary\nDone.\n## Verification\nVerified.\n## Residual Risk\nNone.\n" +
                "## Same Mechanism Elsewhere\nChecked.\n",
          },
        }),
      });
      return prepared;
    };
    const complete = (cell: RepoCellOperationalContext) =>
      completeTask(cell, { kind: "task-complete", taskId: "task", executionId: "execution" }, {
        ...binding,
        authorizationDecision: { outcome: "allowed" },
      } as RepoCellBinding) as Promise<Record<string, unknown>>;

    const archived = setup({ archiveOnComplete: true }, (action: unknown) => {
      assert.deepEqual(action, {
        kind: "task-archive",
        taskIds: ["task"],
        reason: "Archived automatically: the task's preset profile declares archiveOnComplete.",
      });
      return { outcome: "applied", opId: "archived" } as ReturnType<RepoCellOperationalContext["archiveTasks"]>;
    });
    assert.deepEqual((await complete(archived.cell)).steps, [{ outcome: "applied", opId: "archived" }]);

    const failed = setup({ archiveOnComplete: true }, () => {
      throw Object.assign(new Error("archive conflict"), { code: "invalid_disposition" });
    });
    const failedReceipt = await complete(failed.cell);
    assert.equal(failedReceipt.outcome, "applied");
    assert.match((failedReceipt.warnings as string[])[0]!, /Auto-archive after completion failed: archive conflict/u);

    const baseline = setup({}, () => assert.fail("baseline tasks never auto-archive"));
    assert.deepEqual((await complete(baseline.cell)).steps, []);

    const alreadyArchived = setup({ archiveOnComplete: true, packageDisposition: "archived" }, () =>
      assert.fail("an already-archived task skips the archive write"),
    );
    assert.deepEqual((await complete(alreadyArchived.cell)).steps, []);
  });
}

// --- Consolidated from repo-settings-local.test.ts ---
{
  function settingsStateFor(rootDir: string, appended: { count: number } = { count: 0 }) {
    const repository = {
        schema: "settings/v1",
        settingsId: "repository",
        defaultVertical: INITIAL_SETTINGS_V1.defaultVertical,
        defaultPreset: INITIAL_SETTINGS_V1.defaultPreset,
        defaultProfile: INITIAL_SETTINGS_V1.defaultProfile,
        scaffolds: INITIAL_SETTINGS_V1.scaffolds,
        decisions: { enabledPoints: ["example@0123456789ab"] },
        runtime: { allowedKinds: ["codex"] },
      },
      cell = {
        rootDir,
        input: { repoId: "settings-local" },
        projection: { getEntity: () => ({ value: repository }) },
        store: {
          readHead: () => ({ revision: 3 }),
          append: () => {
            appended.count += 1;
            throw new Error("local settings must not append");
          },
        },
        cellCodedError: (_code: string, message: string) => new Error(message),
        operationId: () => "settings-local-op",
        now: () => "2026-08-27T00:00:00.000Z",
      };
    return makeRepoCellSettingsState(cell);
  }

  test("local state stays local and does not append a settings event", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-local-"));
    try {
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness/harness.yaml"), "settings:\n  defaultVertical: software/coding\n");
      const appended = { count: 0 },
        settings = settingsStateFor(rootDir, appended),
        changed = settings.writeLocal(localSettings({ locale: "zh-CN" }));
      assert.equal(changed, true);
      assert.equal(appended.count, 0);
      assert.equal(settings.read().locale, "zh-CN");
      const localPath = path.join(rootDir, ".harness/settings.local.json");
      assert.equal(existsSync(localPath), true);
      assert.deepEqual(JSON.parse(readFileSync(localPath, "utf8")), {
        schema: "settings-local/v1",
        nodeTaskMaterializationPolicy: "include_done",
        locale: "zh-CN",
        gui: { connectTimeoutMs: 2000, requestTimeoutMs: 30000, terminalBrowser: "embedded" },
        fleetBackup: { enabled: false, retentionCount: 3 },
      });
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("local provider and Agent bindings overlay the shared capability and decision point settings", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-local-provider-bindings-"));
    try {
      const state = settingsStateFor(rootDir);
      state.writeLocal(
        localSettings({
          decisions: { provider: "local-decisions" },
          runtime: { allowedInstances: ["local-codex", "local-backup"] },
          runtimeAgentBindings: [{ agentId: "worker", instance: "local-codex", preferredInstances: ["local-backup"] }],
        }),
      );
      const settings = state.read();
      assert.deepEqual(settings.decisions, { enabledPoints: ["example@0123456789ab"], provider: "local-decisions" });
      assert.deepEqual(settings.runtime.allowedKinds, ["codex"]);
      assert.deepEqual(settings.runtime.allowedInstances, ["local-codex", "local-backup"]);
      assert.equal(Object.hasOwn(repositorySettings(settings).runtime, "allowedInstances"), false);
      assert.equal(Object.hasOwn(repositorySettings(settings).decisions, "provider"), false);
      const worker = { id: "worker", name: "Worker", instructions: "Work.", runtimes: [{ type: "codex" }] };
      const pinnedWorker = applyLocalAgentBinding({ readSettings: state.read }, worker);
      assert.deepEqual(pinnedWorker, {
        ...worker,
        instance: "local-codex",
        preferredInstances: ["local-backup"],
      });
      const instances = [
        {
          instanceId: "local-backup",
          kindId: "codex",
          models: ["gpt-6.1-sol"],
          enabled: true,
          authReadiness: { status: "ready", code: null, hint: null },
        },
        {
          instanceId: "local-codex",
          kindId: "codex",
          models: ["gpt-6.1-sol"],
          enabled: true,
          authReadiness: { status: "ready", code: null, hint: null },
        },
      ] as never;
      assert.deepEqual(
        resolveRuntimeInstanceCandidates({
          requested: pinnedWorker.instance,
          agent: pinnedWorker,
          instances,
          sessions: [],
          allowedInstanceIds: settings.runtime.allowedInstances,
        }),
        ["local-codex"],
      );

      state.writeLocal(
        localSettings({
          runtime: { allowedInstances: ["local-codex", "local-backup"] },
          runtimeAgentBindings: [{ agentId: "worker", preferredInstances: ["local-backup"] }],
        }),
      );
      const preferredWorker = applyLocalAgentBinding({ readSettings: state.read }, worker);
      assert.deepEqual(
        resolveRuntimeInstanceCandidates({
          agent: preferredWorker,
          instances,
          sessions: [],
          allowedInstanceIds: state.read().runtime.allowedInstances,
        }),
        ["local-backup", "local-codex"],
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("a local file written before the gui fields existed reads back with their declared defaults", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-local-legacy-"));
    try {
      mkdirSync(path.join(rootDir, ".harness"), { recursive: true });
      writeFileSync(
        path.join(rootDir, ".harness/settings.local.json"),
        `${JSON.stringify({ schema: "settings-local/v1", locale: "zh-CN" })}\n`,
      );
      const settings = settingsStateFor(rootDir),
        local = settings.readLocal();
      assert.equal(local.locale, "zh-CN");
      assert.equal(local.gui.connectTimeoutMs, 2000);
      assert.equal(local.gui.requestTimeoutMs, 30_000);
      assert.equal(local.gui.terminalBrowser, "embedded");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("a gui deadline update keeps the machine's current locale and takes effect on read", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-local-gui-"));
    try {
      mkdirSync(path.join(rootDir, ".harness"), { recursive: true });
      const settings = settingsStateFor(rootDir),
        current = settings.readLocal(),
        raised: LocalSettingsV1 = { ...current, gui: { ...current.gui, requestTimeoutMs: 60_000 } },
        changed = settings.writeLocal(raised);
      assert.equal(changed, true);
      assert.equal(settings.read().locale, current.locale);
      assert.equal(settings.read().gui.requestTimeoutMs, 60_000);
      // Writing the same value again is no change.
      assert.equal(settings.writeLocal(raised), false);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("role defaults survive old preference files and local policy updates reach live configurations only on this node", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-policy-")),
      other = mkdtempSync(path.join(tmpdir(), "ha-settings-policy-other-"));
    try {
      mkdirSync(path.join(rootDir, ".harness"));
      writeFileSync(
        path.join(rootDir, ".harness/settings.local.json"),
        JSON.stringify({ schema: "settings-local/v1", locale: "zh-CN" }),
      );
      const center = nodeMaterializationStorage({ rootDir, mode: "remote-center" }),
        edge = nodeMaterializationStorage({ rootDir, mode: "remote-edge" }),
        otherNode = nodeMaterializationStorage({ rootDir: other, mode: "remote-edge" });
      assert.equal(center.nodeTaskMaterializationPolicy, "none");
      assert.equal(edge.nodeTaskMaterializationPolicy, "in_flight");
      const settings = settingsStateFor(rootDir);
      settings.writeLocal({ ...settings.readLocal(), nodeTaskMaterializationPolicy: "include_done" });
      assert.equal(edge.nodeTaskMaterializationPolicy, "include_done");
      assert.equal(center.nodeTaskMaterializationPolicy, "include_done");
      assert.equal(otherNode.nodeTaskMaterializationPolicy, "in_flight");
    } finally {
      removeTempRepository(rootDir);
      removeTempRepository(other);
    }
  });
}
