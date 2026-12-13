// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { connect } from "node:tls";
import type { Worker } from "node:worker_threads";
import { CONTRACT_VERSION_1_0, INITIAL_SETTINGS_V1, TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { activateEmptyCanonicalGeneration, openSqliteEventStore } from "@harness-anything/storage";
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

  postMessage(message: RepoWriterRequestV1 | RepoWriterControlV1 | RepoWriterCancelV1 | RepoWriterCapabilityResultV1) {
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

  let advancedHead = initialPos;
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
