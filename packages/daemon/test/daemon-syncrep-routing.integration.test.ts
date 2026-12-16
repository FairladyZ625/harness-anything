// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test, { describe } from "node:test";
import { Worker } from "node:worker_threads";
import { writerReplicationSequence } from "../src/daemon-host/repo-writer-protocol.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel";
import {
  type CanonicalEventAppendReceipt,
  makePostgresTaskEventStore,
  makeTaskEventReader,
  openPersistentWriterEpoch,
  POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS,
  type PostgresTaskEventStoreRequest,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { startManagedPostgresFixture } from "../../storage/test/postgres/managed-postgres.fixture.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import {
  bundle,
  eventAt,
  initRepo,
  event as taskCreatedTemplate,
} from "../../storage/test/store/task-event-store.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import { openRepoCellProxy } from "../src/daemon-host/repo-cell-proxy.ts";
import type { RepoWriterCapabilityCallV1, RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";
import { REPO_WRITER_QUEUE_LIMIT } from "../src/daemon-host/writer-request-queue.ts";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { G1_METRICS, G1_OPERATIONS, measureWriteCostScaling } from "./fixtures/g1-write-cost-scaling.ts";
import { probedOrchestrationHost } from "./fixtures/orchestration-probe.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  fixtureFence,
  openBootstrappedRepoCell,
  seedSettingsEvent,
  settleSettingsEvent,
} from "./repo-settings.fixture.ts";
import { actor, initRepo as initTaskSurfaceRepo } from "./task-surface.fixtures.ts";

// --- Original host: daemon-syncrep-routing.integration.test.ts ---
describe("daemon-syncrep-routing", () => {
  async function synchronous(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>, enabled: boolean) {
    console.log("S3_GUC", "alter", enabled);
    await fixture.adminPool.query(
      enabled ? "ALTER SYSTEM SET synchronous_standby_names='*'" : "ALTER SYSTEM RESET synchronous_standby_names",
    );
    console.log("S3_GUC", "reload", enabled);
    await fixture.adminPool.query("SELECT pg_reload_conf()");
    let observed = (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names;
    console.log("S3_GUC", "observed", JSON.stringify(observed), enabled);
    while (observed !== (enabled ? "*" : "")) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      observed = (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names;
    }
  }

  test(
    "C2-C5: real RepoCell read pool, receipt and PG backup progress while its writer waits in SyncRep",
    { timeout: 120_000 },
    async (t) => {
      const fixture = await pgRuntimeFixture(),
        root = join(fixture.root, "repo"),
        repoId = workspaceId("s3-routing"),
        storage = {
          backend: "postgres" as const,
          connectionString: fixture.connectionString,
          authorityConnectionString: fixture.managementConnectionString,
          materialize: false,
          scope: { tenantId: "s3", projectId: "s3", readers: ["person-1"], policyEpoch: 1 },
        };
      mkdirSync(root, { recursive: true });
      const rootDir = canonicalRoot(root);
      provisionPolicyTestRepository(repoId);
      const fence = fixtureFence(repoId, rootDir, join(fixture.root, "epochs"), storage);
      await settleSettingsEvent({ repoId, rootDir, storage, writerEpochFence: fence });
      console.log("S3_STAGE", "seeded");
      const releaseSyncRepOnAbort = () => {
        void synchronous(fixture, false);
      };
      t.signal.addEventListener("abort", releaseSyncRepOnAbort, { once: true });
      const binding = withPolicyGroup(
        {
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local" as const,
          writerEpochFence: fence,
          writerEpoch: fence.epoch,
        },
        "maintainer",
      );
      let terminateCalls = 0;
      let attemptedOpId: string | undefined;
      const requests: RepoWriterRequestV1[] = [];
      const cell = await openRepoCellProxy(
        {
          repoId,
          rootDir,
          storage,
          ownerId: "s3",
          defaultWriterEpochFence: fence,
          authorizationCenter: policyTestCenter,
        },
        {
          createWriterWorker: (url, options) => {
            const worker = new Worker(url, options),
              terminate = worker.terminate.bind(worker);
            worker.on("orchestration-post", (message: RepoWriterRequestV1) => {
              if (message.schema === "harness-repo-writer-request/v1") requests.push(message);
            });
            worker.on("message", (message: { schema?: string; capability?: string; payload?: { opId?: string } }) => {
              if (
                message.schema === "harness-repo-writer-capability-call/v1" &&
                message.capability === "writeOperation"
              )
                attemptedOpId = message.payload?.opId;
            });
            worker.terminate = () => {
              terminateCalls++;
              return terminate();
            };
            return worker;
          },
        },
      );
      console.log("S3_STAGE", "writer-open");
      const independentDirectory = join(fixture.root, "independent");
      mkdirSync(independentDirectory);
      const independentRoot = canonicalRoot(independentDirectory),
        independentId = workspaceId("s3-independent");
      initRepo(independentRoot);
      provisionPolicyTestRepository(independentId);
      const independentFence = fixtureFence(independentId, independentRoot, join(fixture.root, "independent-epochs"));
      await settleSettingsEvent({
        repoId: independentId,
        rootDir: independentRoot,
        writerEpochFence: independentFence,
      });
      const independent = await openRepoCellProxy({
          repoId: independentId,
          rootDir: independentRoot,
          ownerId: "s3-independent",
          defaultWriterEpochFence: independentFence,
          authorizationCenter: policyTestCenter,
        }),
        independentBinding = { ...binding, writerEpochFence: independentFence, writerEpoch: independentFence.epoch };
      let inflight: Promise<unknown> | undefined;
      try {
        const baseline = await cell.run(
          { kind: "task-create", taskId: "task-s3-baseline", title: "Attempt_0", riskTier: "low" },
          binding,
        );
        console.log("S3_STAGE", "baseline-receipt");
        assert.equal(baseline.outcome, "applied", JSON.stringify(baseline));
        const position = await fixture.adminPool.query(
          "SELECT sequence FROM ha_replication_positions WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND last_op_id=$4",
          [storage.scope.tenantId, storage.scope.projectId, repoId, baseline.opId],
        );
        assert.equal(position.rowCount, 1);
        assert.equal(Reflect.get(baseline, writerReplicationSequence), Number(position.rows[0].sequence));
        await cell.settlePendingMaterialization("baseline");
        // Warm every reader lane outside the measured interruption window.
        await Promise.all(
          Array.from({ length: 4 }, () => cell.run({ kind: "receipt-show", opId: baseline.opId }, binding)),
        );
        console.log("S3_STAGE", "readers-warmed");
        const seed = await cell.fleetBackup!({ directory: join(fixture.root, "backup-warm"), writerEpochFence: fence });
        assert.ok(seed.size > 0);
        console.log("S3_STAGE", "backup-warmed");
        attemptedOpId = undefined;
        await synchronous(fixture, true);
        console.log("S3_STAGE", "strict-enabled");
        const abort = new AbortController();
        inflight = cell.run(
          { kind: "task-create", taskId: "task-s3-blocked", title: "Attempt_X", riskTier: "low" },
          binding,
          abort.signal,
        );
        let completed: unknown;
        void inflight.then(
          (value) => {
            completed = value;
          },
          (error: unknown) => {
            completed = { error: String(error) };
          },
        );
        // A management acknowledgement identifies every owner, including epoch authority connections.
        let blocked: { pid: number; usename: string; query: string }[] = [];
        while (!blocked.length) {
          if (t.signal.aborted) throw new Error("SyncRep observation cancelled by test hang guard");
          if (completed !== undefined)
            throw new Error(`Write settled before SyncRep barrier: ${JSON.stringify(completed)}`);
          blocked = (
            await fixture.adminPool.query(
              "SELECT pid,usename,left(query,100) AS query FROM pg_stat_activity WHERE wait_event='SyncRep' AND state='active'",
            )
          ).rows;
          if (!blocked.length) await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        console.log("S3_BLOCKED_OWNER", JSON.stringify(blocked));
        assert.equal(
          blocked[0]!.usename,
          "ha_runtime",
          "epoch authority must not block before the canonical append; see pg-epoch-transaction.integration.test.ts",
        );
        assert.ok(attemptedOpId, "the actual attempted publication identity must precede COMMIT");
        console.log("S3_STAGE", "syncrep-blocked");
        // dec_04A9211B073F29F0FC1E1CA573 CH2: an unbounded DB COMMIT cannot occupy another repository's host turn.
        const independentReceipt = await independent.run(
          { kind: "task-create", taskId: "task-s3-independent", title: "another repository", riskTier: "low" },
          independentBinding,
        );
        assert.equal(independentReceipt.outcome, "applied", JSON.stringify(independentReceipt));
        console.log("S3_STAGE", "independent-write-complete");
        const at = performance.now();
        const [read, oldReceipt, absent] = await Promise.all([
          cell.read("repo.tasks.list", {}, binding),
          cell.run({ kind: "receipt-show", opId: baseline.opId }, binding),
          cell.run({ kind: "receipt-show", opId: attemptedOpId }, binding),
        ]);
        const readMs = performance.now() - at;
        console.log("S3_STAGE", "reads-complete", readMs);
        assert.equal(oldReceipt.proof?.durable, true, JSON.stringify(oldReceipt));
        assert.ok(
          ["operation_not_published", "publication_indeterminate"].includes(String(absent.code)),
          JSON.stringify(absent),
        );
        assert.ok(read);
        const backup = await cell.fleetBackup!({
          directory: join(fixture.root, "backup-blocked"),
          writerEpochFence: fence,
        });
        assert.ok(backup.size > 0);
        console.log("S3_STAGE", "backup-complete");
        const beforeQueue = requests.length,
          queuedAbort = new AbortController();
        const cancelled = assert.rejects(
          cell.run({ kind: "task-create", taskId: "task-s3-queued", title: "cancelled" }, binding, queuedAbort.signal),
          { name: "AbortError" },
        );
        // Proxy admission yields once; letting that turn complete puts the request in the host FIFO.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const cancelAt = performance.now();
        queuedAbort.abort();
        await cancelled;
        const cancelMs = performance.now() - cancelAt;
        assert.equal(requests.length, beforeQueue);
        const cancelledRows = (
          await fixture.adminPool.query(
            "SELECT count(*)::int AS n FROM ha_events WHERE event_json LIKE '%task-s3-queued%'",
          )
        ).rows[0]!.n;
        assert.equal(cancelledRows, 0);
        const controllers = Array.from({ length: REPO_WRITER_QUEUE_LIMIT - 1 }, () => new AbortController());
        const waiting = controllers.map((controller, i) =>
          assert.rejects(
            cell.run(
              { kind: "task-create", taskId: `task-s3-capacity-${i}`, title: "never dispatched" },
              binding,
              controller.signal,
            ),
            { name: "AbortError" },
          ),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        const overloadedAt = performance.now();
        await assert.rejects(
          cell.run({ kind: "task-create", taskId: "task-s3-overloaded", title: "overloaded" }, binding),
          { code: "write_overloaded", data: { retryable: true } },
        );
        const overloadMs = performance.now() - overloadedAt;
        assert.equal(requests.length, beforeQueue);
        for (const controller of controllers) controller.abort();
        await Promise.all(waiting);
        assert.equal(
          (
            await fixture.adminPool.query(
              "SELECT count(*)::int AS n FROM ha_events WHERE event_json LIKE '%task-s3-capacity-%' OR event_json LIKE '%task-s3-overloaded%'",
            )
          ).rows[0]!.n,
          0,
        );
        const detachAt = performance.now();
        abort.abort();
        const detached = (await inflight) as { outcome: string; opId: string };
        assert.equal(detached.outcome, "indeterminate", JSON.stringify(detached));
        assert.ok(detached.opId);
        assert.equal(detached.opId, attemptedOpId);
        const detachMs = performance.now() - detachAt;
        assert.equal(terminateCalls, 0);
        assert.ok(
          (
            await fixture.adminPool.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event='SyncRep'", [
              blocked[0]!.pid,
            ])
          ).rows.length,
        );
        const next = cell.run({ kind: "task-create", taskId: "task-s3-next", title: "next", riskTier: "low" }, binding);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(requests.length, beforeQueue, "caller detach cannot release the underlying slot");
        await synchronous(fixture, false);
        const continued = await next;
        assert.equal(continued.outcome, "applied", JSON.stringify(continued));
        const confirmed = await cell.run({ kind: "receipt-show", opId: detached.opId }, binding);
        assert.equal(confirmed.proof?.durable, true, JSON.stringify(confirmed));
        assert.equal(terminateCalls, 0);
        console.log(
          "S3_C2_C5",
          JSON.stringify({
            readMs,
            cancelMs,
            overloadMs,
            queueLimit: REPO_WRITER_QUEUE_LIMIT,
            detachMs,
            cancelledRows,
            blockedPid: blocked[0]!.pid,
            terminateCalls,
            oldDurable: oldReceipt.proof?.durable,
            callerOutcome: detached.outcome,
            opId: detached.opId,
            afterRecoveryDurable: confirmed.proof?.durable,
            backupBytes: backup.size,
          }),
        );
      } finally {
        t.signal.removeEventListener("abort", releaseSyncRepOnAbort);
        await synchronous(fixture, false);
        await inflight;
        await independent.close();
        await cell.close();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );

  for (const before of [true, false])
    test(
      `daemon C6${before ? "a" : "b"}: ${before ? "abort" : "commit"} wins across both real worker threads`,
      { timeout: 60_000 },
      async () => {
        const fixture = await pgRuntimeFixture(),
          repoId = workspaceId(`daemon-cas-${before}`),
          gate = new Int32Array(new SharedArrayBuffer(4)),
          reached = new Int32Array(new SharedArrayBuffer(4)),
          stats = new Int32Array(new SharedArrayBuffer(12)),
          storage = {
            backend: "postgres" as const,
            connectionString: fixture.connectionString,
            scope: { tenantId: "s3", projectId: "cas", policyEpoch: 1, readers: [] },
          };
        const requests: RepoWriterRequestV1[] = [];
        let terminateCalls = 0;
        const supervisor = await openWriterSupervisor(
          { repoId, rootDir: canonicalRoot(fixture.root), ownerId: "cas", storage },
          {
            connectHost: () => undefined,
            createWorker: () => {
              const worker = new Worker(new URL("./fixtures/syncrep-cas-worker.ts", import.meta.url), {
                workerData: { storage, repoId, gate, reached, stats, before },
              });
              const post = worker.postMessage.bind(worker),
                terminate = worker.terminate.bind(worker);
              worker.postMessage = (request: RepoWriterRequestV1) => {
                if (request.schema === "harness-repo-writer-request/v1") requests.push(request);
                post(request);
              };
              worker.terminate = () => {
                terminateCalls++;
                return terminate();
              };
              return worker;
            },
          },
        );
        const append = (revision: number) => ({
          operation: "append",
          bundle: bundle(eventAt(revision)),
          expectedRevision: revision - 1,
          writerFence: { repoId, holderId: "direct-store", epoch: 1 },
        });
        let next: Promise<unknown> | undefined;
        try {
          const abort = new AbortController(),
            pending = supervisor.request("run", append(1), undefined, abort.signal);
          const outcome = before ? assert.rejects(pending, { name: "AbortError" }) : pending;
          await Atomics.waitAsync(reached, 0, 0).value;
          const state = requests[0]!.writeRequest!.state;
          assert.equal(Atomics.load(state, 1), before ? 0 : 1);
          abort.abort();
          assert.equal(Atomics.load(state, 1), before ? -1 : 1);
          if (!before) {
            const receipt = (await pending) as { outcome: string; opId: string };
            assert.equal(receipt.outcome, "indeterminate");
            assert.equal(receipt.opId, append(1).bundle.event.opId);
          }
          next = supervisor.request("run", append(before ? 1 : 2));
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(requests.length, 1, "detach/abort cannot free the underlying slot");
          assert.equal(terminateCalls, 0);
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          await outcome;
          await next;
          assert.equal(Atomics.load(stats, 0), before ? 1 : 2); // next commits after the contested operation
          assert.equal(Atomics.load(stats, 1), before ? 1 : 0);
          assert.equal(Atomics.load(stats, 2), 0);
          assert.equal(terminateCalls, 0);
          const rows = await fixture.adminPool.query("SELECT revision FROM ha_repo_heads WHERE repo_id=$1", [repoId]);
          assert.equal(Number(rows.rows[0]!.revision), before ? 1 : 2);
          console.log(
            "S3_REAL_C6",
            JSON.stringify({
              before,
              contestedCommitCalls: Atomics.load(stats, 0) - 1,
              rollbackCalls: Atomics.load(stats, 1),
              terminateCalls,
              phase: state[1],
              finalRevision: rows.rows[0]!.revision,
            }),
          );
        } finally {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          await next;
          await supervisor.close();
          await fixture.pool.end();
          await fixture.close();
        }
      },
    );

  test(
    "daemon C3: a pre-dispatched queued write cancels while its predecessor remains in real SyncRep",
    { timeout: 60_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        repoId = workspaceId("daemon-predispatched-cancel"),
        gate = new Int32Array(new SharedArrayBuffer(4)),
        reached = new Int32Array(new SharedArrayBuffer(4)),
        queued = new Int32Array(new SharedArrayBuffer(4)),
        stats = new Int32Array(new SharedArrayBuffer(12)),
        storage = {
          backend: "postgres" as const,
          connectionString: fixture.connectionString,
          scope: { tenantId: "s3", projectId: "queued-cancel", policyEpoch: 1, readers: [] },
        },
        requests: RepoWriterRequestV1[] = [];
      let terminateCalls = 0;
      const supervisor = await openWriterSupervisor(
        { repoId, rootDir: canonicalRoot(fixture.root), ownerId: "queued-cancel", storage },
        {
          connectHost: () => undefined,
          createWorker: () => {
            const worker = new Worker(new URL("./fixtures/syncrep-cas-worker.ts", import.meta.url), {
              workerData: { storage, repoId, gate, reached, queued, stats, before: false, staged: true },
            });
            const post = worker.postMessage.bind(worker),
              terminate = worker.terminate.bind(worker);
            worker.postMessage = (request: RepoWriterRequestV1) => {
              if (request.schema === "harness-repo-writer-request/v1") requests.push(request);
              post(request);
            };
            worker.terminate = () => {
              terminateCalls++;
              return terminate();
            };
            return worker;
          },
        },
      );
      const append = (revision: number, opId: string) => ({
        operation: "append",
        bundle: bundle({ ...eventAt(revision), opId, eventId: `event-${opId}` }),
        expectedRevision: revision - 1,
        writerFence: { repoId, holderId: "direct-store", epoch: 1 },
      });
      let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined, next: Promise<unknown> | undefined;
      try {
        await synchronous(fixture, true);
        const abort = new AbortController();
        first = supervisor.request("run", append(1, "head-syncrep"));
        second = supervisor.request("run", append(2, "cancelled-before-turn"), undefined, abort.signal);
        const cancelled = assert.rejects(second, { name: "AbortError" });
        while (Atomics.load(queued, 0) < 2) {
          const count = Atomics.load(queued, 0);
          if (count < 2) await Atomics.waitAsync(queued, 0, count).value;
        }
        assert.equal(requests.length, 2, "both RPCs were dispatched before either acquired its write slot");
        await Atomics.waitAsync(reached, 0, 0).value;
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        for (;;) {
          const waiting = await fixture.adminPool.query(
            "SELECT 1 FROM pg_stat_activity WHERE usename='ha_runtime' AND wait_event='SyncRep' AND state='active'",
          );
          if (waiting.rowCount) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        const abortedAt = performance.now();
        abort.abort();
        assert.equal(
          await Promise.race([
            cancelled.then(() => "cancelled"),
            new Promise<string>((resolve) => setImmediate(() => resolve("still waiting"))),
          ]),
          "cancelled",
          "caller cancellation must not wait for the first COMMIT or a worker message",
        );
        const cancelMs = performance.now() - abortedAt;
        assert.equal(supervisor.status().queueDepth, 2, "both underlying owners remain bounded through cleanup");
        assert.equal(terminateCalls, 0);
        assert.equal(
          (
            await fixture.adminPool.query("SELECT 1 FROM ha_events WHERE repo_id=$1 AND op_id=$2", [
              repoId,
              "cancelled-before-turn",
            ])
          ).rowCount,
          0,
        );
        await synchronous(fixture, false);
        await first;
        await cancelled;
        while (supervisor.status().queueDepth !== 0) await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(
          (
            await fixture.adminPool.query("SELECT 1 FROM ha_events WHERE repo_id=$1 AND op_id=$2", [
              repoId,
              "cancelled-before-turn",
            ])
          ).rowCount,
          0,
          "a delayed cancel message cannot allow a ghost write after SyncRep recovers",
        );
        assert.equal(stats[0], 1);
        assert.equal(stats[1], 0);
        next = supervisor.request("run", append(2, "after-queued-cleanup"));
        await next;
        assert.equal(
          Number(
            (await fixture.adminPool.query("SELECT revision FROM ha_repo_heads WHERE repo_id=$1", [repoId])).rows[0]!
              .revision,
          ),
          2,
        );
        console.log(
          "S3_PREDISPATCHED_C3",
          JSON.stringify({ cancelMs, cancelledRows: 0, terminateCalls, finalRevision: 2, queueDepthAfterCleanup: 0 }),
        );
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        await synchronous(fixture, false);
        await Promise.allSettled(
          [first, second, next].filter((value): value is Promise<unknown> => value !== undefined),
        );
        await supervisor.close();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );
});

// --- Consolidated from writer-canonical-store.integration.test.ts ---
describe("writer-canonical-store", () => {
  test("RepoWriter sends complete PG operations asynchronously and drains before returning the borrowed pool", async () => {
    const fixture = await startManagedPostgresFixture(),
      root = mkdtempSync(path.join(tmpdir(), "ha-writer-pg-")),
      repoId = workspaceId("writer-canonical-pg"),
      rootDir = canonicalRoot(root),
      scope = { tenantId: "writer-tenant", projectId: "writer-project", readers: [], policyEpoch: 1 },
      writerFence = { repoId, holderId: "writer-host", epoch: 1 },
      calls: RepoWriterCapabilityCallV1[] = [];
    let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
    try {
      for (const statement of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await fixture.adminPool.query(statement);
      const store = makePostgresTaskEventStore({ pool: fixture.adminPool, repoId, scope });
      let execute = store.execute;
      initRepo(root);
      seedSettingsEvent({ repoId, rootDir });
      supervisor = await openWriterSupervisor(
        { repoId, rootDir, ownerId: "pg-writer-test" },
        {
          canonicalStore: (request, signal) => execute(request, signal),
          createWorker: (url, options) => {
            const worker = new Worker(url, options);
            worker.on("message", (message: RepoWriterCapabilityCallV1) => {
              if (
                message.schema === "harness-repo-writer-capability-call/v1" &&
                message.capability === "canonicalStore"
              )
                calls.push(message);
            });
            return worker;
          },
        },
      );
      const request: PostgresTaskEventStoreRequest = {
        operation: "append",
        bundle: bundle(eventAt(1)),
        expectedRevision: 0,
        writerFence,
      };
      const receipt = await supervisor.request<CanonicalEventAppendReceipt>("canonicalStore", request);
      assert.equal(receipt.revision, 1);
      assert.equal(calls.length, 1, "one complete bundle crosses the worker boundary once");
      assert.equal(calls[0]!.sync, undefined, "PG never enters the blocking capability bridge");
      assert.equal((await store.readHead())!.revision, 1);
      await assert.rejects(
        supervisor.request("canonicalStore", {
          ...request,
          expectedRevision: 1,
          bundle: { ...bundle(eventAt(2)), plan: { commandType: eventAt(2).type, targets: [] } },
        }),
        { code: "invalid_write_plan" },
      );
      assert.equal((await store.readHead())!.revision, 1, "freezing transport data never replaces bundle validation");
      const next: PostgresTaskEventStoreRequest = { ...request, bundle: bundle(eventAt(2)), expectedRevision: 1 };
      await assert.rejects(supervisor.request("canonicalStore", { ...next, expectedRevision: 0 }), {
        code: "revision_conflict",
      });

      const entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      execute = makePostgresTaskEventStore({
        pool: fixture.adminPool,
        repoId,
        scope,
        project: async () => {
          entered.resolve();
          await release.promise;
        },
      }).execute;
      const abort = new AbortController();
      const cancelled = assert.rejects(
        supervisor.request("canonicalStore", next, undefined, abort.signal),
        /cancel canonical operation/u,
      );
      await entered.promise;
      abort.abort(new Error("cancel canonical operation"));
      release.resolve();
      await cancelled;
      assert.equal((await store.readHead())!.revision, 1, "aborted transaction never advances head");

      const draining = Promise.withResolvers<void>(),
        drained = Promise.withResolvers<void>();
      execute = makePostgresTaskEventStore({
        pool: fixture.adminPool,
        repoId,
        scope,
        project: async () => {
          draining.resolve();
          await drained.promise;
        },
      }).execute;
      const inFlight = assert.rejects(supervisor.request("canonicalStore", next), { code: "daemon_closing" });
      await draining.promise;
      const closing = supervisor.close();
      drained.resolve();
      await Promise.all([closing, inFlight]);
      assert.equal((await store.readHead())!.revision, 1);
      assert.equal(
        (await fixture.adminPool.query("SELECT 1 AS alive")).rows[0]!.alive,
        1,
        "pool lifecycle stays with the host",
      );
      assert.ok(calls.every((call) => call.sync === undefined));
      process.stdout.write(
        `PG_REPO_WRITER_CAPABILITY calls=${calls.length} blocking_calls=0; cancellation and drain rolled back in-flight transactions\n`,
      );
    } finally {
      await supervisor?.close();
      await fixture.close();
      removeTempRepository(root);
    }
  });
});

// --- Consolidated from writer-open-progress.integration.test.ts ---
describe("writer-open-progress", () => {
  test("cold writer open publishes committed cuts before a large projection batch and hot open stays current", async () => {
    await withTempStoreAsync(async (rootDir) => {
      for (const args of [
        ["init", "-q"],
        ["config", "user.name", "Writer Open Fixture"],
        ["config", "user.email", "writer-open@example.invalid"],
        ["commit", "--allow-empty", "-qm", "fixture"],
      ])
        execFileSync("git", args, { cwd: rootDir, stdio: "pipe" });
      const repoId = "writer-open-progress";
      const store = seedSettingsEvent({ repoId, rootDir, keepOpen: true })!;
      for (let revision = 2; revision <= 513; revision++) {
        const task = {
            ...taskCreatedTemplate.payload.task,
            taskId: `task-${revision}`,
            title: `Writer open ${revision}`,
          },
          event = {
            ...taskCreatedTemplate,
            workspaceRevision: revision,
            opId: `open-${revision}`,
            eventId: `open-${revision}`,
            taskId: task.taskId,
            payload: { ...taskCreatedTemplate.payload, task },
          };
        store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      }
      await store.drain();
      removeTempRepository(path.join(rootDir, ".harness/cache"));
      for (const cold of [true, false]) {
        const phases: string[] = [],
          cuts: number[] = [],
          recoveryProgress: number[] = [];
        const cell = await openRepoWriterCell(
          {
            repoId: workspaceId(repoId),
            rootDir: canonicalRoot(rootDir),
            ownerId: "writer-open-test",
            onOpenProgress(progress) {
              phases.push(progress.phase);
              if (progress.phase === "recovering" && progress.applied !== null) recoveryProgress.push(progress.applied);
              if (progress.phase === "catching-up") {
                assert.equal(progress.total, 513);
                assert.equal(progress.applied, progress.watermark);
                cuts.push(progress.watermark!);
              }
            },
          },
          { close: async () => undefined } as never,
        );
        try {
          assert.equal(cell.status().state, "attached");
          if (cold) {
            assert.ok(recoveryProgress.length >= 3);
            assert.ok(
              recoveryProgress.every((applied, index) => index === 0 || applied > recoveryProgress[index - 1]!),
            );
            assert.equal(cuts.at(-1), 513);
            assert.ok(cuts.length > 3);
            assert.ok(cuts.every((watermark, index) => index === 0 || watermark > cuts[index - 1]!));
            assert.deepEqual([...new Set(phases)], ["recovering", "catching-up", "restoring-runtimes"]);
          } else {
            assert.deepEqual(cuts, []);
            assert.deepEqual([...new Set(phases)], ["recovering", "restoring-runtimes"]);
          }
        } finally {
          await cell.close();
        }
      }
    });
  });
});

// --- Consolidated from writer-cut-publication-cost.integration.test.ts ---
describe("writer-cut-publication-cost", () => {
  test("publishing completed writer cuts retains every existing 200-event operation budget", async (t) => {
    const measured = await measureWriteCostScaling(200),
      budgets = JSON.parse(readFileSync(new URL("../../../tools/gates/cost-budget.json", import.meta.url), "utf8"))
        .writeCostScaling.budgets;
    const exceeded: string[] = [];
    for (const operation of G1_OPERATIONS)
      for (const metric of G1_METRICS)
        if (measured.counts[operation][metric] > budgets[operation][metric])
          exceeded.push(
            `${operation}.${metric}: ${measured.counts[operation][metric]} > ${budgets[operation][metric]}`,
          );
    t.diagnostic(JSON.stringify(measured.counts));
    assert.deepEqual(exceeded, []);
  });
});

// --- Consolidated from writer-request-cost.integration.test.ts ---
describe("writer-request-cost", () => {
  const initRepo = initTaskSurfaceRepo;

  const openProbe = new URL("./fixtures/writer-epoch-open-probe.mjs", import.meta.url).href;

  test("production writer requests open the epoch database once and never block on the host clock", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-writer-request-cost-")),
      repoId = workspaceId("writer-request-cost"),
      stateRoot = path.join(parent, "writer-epochs"),
      epochOpens: unknown[] = [],
      blockingCalls: string[] = [];
    let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
    try {
      mkdirSync(path.join(parent, "repo"));
      const rootDir = canonicalRoot(path.join(parent, "repo"));
      initRepo(rootDir);
      const authority = openPersistentWriterEpoch({ stateRoot, holderId: "writer-request-cost" }),
        lease = authority.acquire(repoId);
      authority.close();
      const fence = {
        schema: "harness-writer-epoch-fence/v1" as const,
        stateRoot,
        repoId,
        epoch: lease.epoch,
        holderId: lease.holderId,
      };
      await (
        await openBootstrappedRepoCell({
          repoId,
          rootDir,
          ownerId: "writer-request-seed",
          defaultWriterEpochFence: fence,
        })
      ).close();
      supervisor = await openWriterSupervisor(
        // Production configuration: no injected clock, so the writer must read its own.
        {
          repoId,
          rootDir,
          ownerId: "writer-request-cost",
          defaultWriterEpochFence: fence,
          authorizationCenter: policyTestCenter,
        },
        {
          createWorker: (url, options) => {
            const worker = new Worker(url, { ...options, execArgv: [...options.execArgv, "--import", openProbe] });
            worker.on(
              "message",
              (message: { readonly schema?: string; readonly capability?: string; sync?: unknown }) => {
                if (message?.schema === "writer-epoch-open-probe/v1") epochOpens.push(message);
                else if (message?.schema === "writer-physical-capability-probe/v1")
                  blockingCalls.push(String(message.capability));
              },
            );
            return worker;
          },
        },
      );
      const binding = withPolicyGroup(
          { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
          "contributor",
        ),
        opIds: string[] = [],
        startedAt = Date.now();
      for (const taskId of ["task_request_cost_a", "task_request_cost_b"]) {
        const receipt = await supervisor.request<{ readonly outcome: string; readonly opId: string }>(
          "run",
          { action: { kind: "task-create", taskId, title: "Writer request cost" } },
          binding,
        );
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        opIds.push(receipt.opId);
      }
      assert.equal(epochOpens.length, 1, "per-request and append-fence checks must share one epoch handle");
      assert.deepEqual(blockingCalls, [], "a write must not block the writer thread on a host round trip");
      const ledger = makeTaskEventReader({ repoId, rootDir }),
        completedAt = Date.now();
      try {
        for (const opId of opIds) {
          const occurredAt = Date.parse(String(ledger.readEvent(opId)?.occurredAt));
          assert.ok(
            occurredAt >= startedAt - 1_000 && occurredAt <= completedAt,
            "the writer stamps events with its own clock, not one in the future",
          );
        }
      } finally {
        await ledger.drain();
      }
    } finally {
      await supervisor?.close();
      removeTempRepository(parent);
    }
  });

  test("the native Writer probe reports a forbidden synchronous capability post", async () => {
    const worker = new Worker(
      new URL(
        `data:text/javascript,${encodeURIComponent('import { parentPort } from "node:worker_threads"; parentPort.postMessage({schema:"harness-repo-writer-capability-call/v1",capability:"now",sync:{}});')}`,
      ),
      { execArgv: ["--import", openProbe] },
    );
    const messages: { schema?: string; capability?: string }[] = [];
    worker.on("message", (message) => messages.push(message));
    const [code] = await once(worker, "exit");
    assert.equal(code, 0);
    assert.ok(
      messages.some(
        (message) => message.schema === "writer-physical-capability-probe/v1" && message.capability === "now",
      ),
    );
  });

  const sabProbe = new URL("./fixtures/writer-sab-allocation-probe.mjs", import.meta.url).href;

  test("host sync capability round trips reuse one shared buffer pair for the orchestration lifetime", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-writer-sab-cost-")),
      repoId = workspaceId("writer-sab-cost"),
      stateRoot = path.join(parent, "writer-epochs"),
      sabAllocations: number[] = [],
      syncCalls: string[] = [];
    let clock = Date.parse("2026-09-13T00:00:00.000Z");
    let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
    try {
      mkdirSync(path.join(parent, "repo"));
      const rootDir = canonicalRoot(path.join(parent, "repo"));
      initRepo(rootDir);
      const authority = openPersistentWriterEpoch({ stateRoot, holderId: "writer-sab-cost" }),
        lease = authority.acquire(repoId);
      authority.close();
      const fence = {
        schema: "harness-writer-epoch-fence/v1" as const,
        stateRoot,
        repoId,
        epoch: lease.epoch,
        holderId: lease.holderId,
      };
      await (
        await openBootstrappedRepoCell({
          repoId,
          rootDir,
          ownerId: "writer-sab-seed",
          defaultWriterEpochFence: fence,
        })
      ).close();
      supervisor = await openWriterSupervisor(
        // Injected clock capabilities live in the orchestration host, outside the canonical Writer.
        {
          repoId,
          rootDir,
          ownerId: "writer-sab-cost",
          authorizationCenter: policyTestCenter,
          defaultWriterEpochFence: fence,
          now: () => new Date((clock += 1_000)).toISOString(),
        },
        {
          createWorker: (url, options) => {
            const worker = new Worker(url, { ...options, execArgv: [...options.execArgv, "--import", sabProbe] });
            worker.on(
              "message",
              (message: {
                readonly schema?: string;
                readonly capability?: string;
                readonly byteLength?: number;
                sync?: unknown;
              }) => {
                if (message?.schema === "writer-sab-allocation-probe/v1")
                  sabAllocations.push(Number(message.byteLength));
                else if (message?.schema === "harness-repo-writer-capability-call/v1" && message.sync)
                  syncCalls.push(String(message.capability));
              },
            );
            return worker;
          },
          connectHost: probedOrchestrationHost((options) => ({
            ...options,
            execArgv: [...(options.execArgv ?? []), "--import", sabProbe],
          })),
        },
      );
      const binding = withPolicyGroup(
        { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
        "contributor",
      );
      for (const taskId of ["task_sab_a", "task_sab_b", "task_sab_c"]) {
        const receipt = await supervisor.request<{ readonly outcome: string }>(
          "run",
          { action: { kind: "task-create", taskId, title: "SAB reuse" } },
          binding,
        );
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      }
      assert.ok(
        syncCalls.length >= 3,
        `expected the injected clock to cross the fence per write, saw ${syncCalls.length}`,
      );
      // One 1 MiB response buffer serves every round trip: the writer thread blocks in Atomics.wait
      // while the supervisor overwrites the shared bytes, so calls never overlap. (The 8-byte state
      // cell is reused too, but 8-byte SABs are not uniquely attributable here — the kernel's local
      // VCS bridge allocates its own.)
      assert.equal(sabAllocations.filter((byteLength) => byteLength === 1024 * 1024).length, 1);
    } finally {
      await supervisor?.close();
      removeTempRepository(parent);
    }
  });
});
