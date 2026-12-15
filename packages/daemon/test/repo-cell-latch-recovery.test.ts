// harness-test-tier: integration
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  policyTestCenter,
  provisionPolicyTestRepository,
  signInPolicyTestUser,
  withPolicyGroup,
} from "./keycloak-policy.fixtures.ts";
import { execFileSync, spawn } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  commitRuntimeSessionBundle,
  type RuntimeSessionBundle,
} from "@harness-anything/application/internal/commands/entity-action-runtime-session.ts";
import { makeTaskEventReader, openSqliteEventStore, registerDaemonRepo } from "@harness-anything/storage";
import {
  type AuthorizationDecision,
  bindWriterGenerationToken,
  type CanonicalEventStore,
  serializeEventHead,
  sha256Text,
  type TaskProjection,
  type WriteReceipt,
} from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { causeClassOf, chainRepoCellWrite, type RepoCell } from "../src/daemon-host/repo-cell.ts";
import type {
  RepoCell as RepoCell_2,
  RepoCellApiContext,
  RepoCellBinding,
  RepoCellQueueObservation,
} from "../src/daemon-host/repo-cell-types.ts";
import {
  fixtureFence,
  openBootstrappedRepoCell,
  registerBootstrappedDaemonRepo,
  settleSettingsEvent,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { openWriterSupervisor, type WriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import type { RepoWriterStatusV1 } from "../src/daemon-host/repo-writer-protocol.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import { projectedTaskExists } from "../src/daemon-host/repo-cell-receipts.ts";
import { cellCodedError } from "../src/daemon-host/repo-cell-errors.ts";
import { recoveryCommandPolicy } from "../src/daemon-host/recovery-state.ts";
import { enqueueRuntimePublication } from "../src/daemon-host/runtime-publication-queue.ts";
import { appendRuntimeWorkerRecord } from "../src/daemon-host/dispatch-stream.ts";
import type { RuntimeLauncher } from "../src/daemon-host/runtime-spawn-types.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { waitForArrival } from "../../../tools/fixtures/event-arrival.ts";
import { assertPerformanceBudget, performanceBudgetsEnabled } from "../../../tools/fixtures/performance-budget.ts";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import { openRepoCellProxy } from "../src/daemon-host/repo-cell-proxy.ts";
import { openRepoReadClient, REPO_READ_QUEUE_LIMIT, REPO_READ_WORKERS } from "../src/daemon-host/repo-read-pool.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { isJsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import { initIngressRepo, rpc } from "./fixtures/runtime-ingress.ts";
import { copyHarnessLedgerWithCow, copyHarnessRuntimeLedgerWithCow } from "../../gui/test-support/harness-copy.mjs";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { holdRead } from "./fixtures/read-p99-gate.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { readReplicaGeneration, replicaGenerationReaders } from "../src/fleet-sync/fleet/replica-generation.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";

{
  const actor = { principal: { personId: "person-latch" }, executor: null } as const;

  test("runtime session commits reject denied authorization before touching the store", () => {
    let appends = 0;
    assert.throws(
      () =>
        commitRuntimeSessionBundle(
          { append: () => appends++ } as unknown as CanonicalEventStore,
          {} as TaskProjection,
          {} as RuntimeSessionBundle,
          { outcome: "denied" } as unknown as AuthorizationDecision,
          () => {},
        ),
      (error: unknown) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "actor_unauthorized",
    );
    assert.equal(appends, 0);
  });

  test("task identity lookup uses O(1) point existence check when the projection is caught up", () => {
    const calls: string[] = [],
      cell = {
        projection: {
          readCut: () => ({ watermark: 4, sourceRevision: 4 }),
          readTaskExists: (taskId: string) => {
            calls.push(taskId);
            return taskId === "task-projected";
          },
        },
        cellCodedError,
      };
    assert.equal(projectedTaskExists(cell, "task-projected"), true);
    assert.equal(projectedTaskExists(cell, "task-missing"), false);
    assert.deepEqual(calls, ["task-projected", "task-missing"]);
  });

  test("task identity lookup fails closed while the projection lags without querying existence", () => {
    let cutReads = 0,
      existsReads = 0;
    const cell = {
      projection: {
        readCut: () => {
          cutReads += 1;
          return { watermark: 2, sourceRevision: 4 };
        },
        readTaskExists: () => {
          existsReads += 1;
          return true;
        },
      },
      cellCodedError,
    };
    // A lagging projection must fail closed rather than risking a false negative or stale hit.
    for (const attempt of [1, 2]) {
      assert.throws(
        () => projectedTaskExists(cell, "task-projected"),
        (error: Error & { code?: string }) =>
          error.code === "content_not_ready" && /watermark 2, source revision 4/u.test(error.message),
        `attempt ${String(attempt)}`,
      );
    }
    assert.equal(cutReads, 2);
    assert.equal(existsReads, 0);
  });

  test("projection recovery names and carries the reachable rebuild command", () => {
    assert.equal(causeClassOf(new Error("lifecycle document projection mismatch for INDEX.md")), "projection");
    assert.equal(
      causeClassOf(new Error("projection cache ledger identity mismatch; run daemon projection rebuild")),
      "projection",
    );
    assert.equal(causeClassOf(new Error("kernel projection schema 999 is newer than daemon schema 3")), "data-shape");
    assert.equal(causeClassOf(new TypeError("fetch failed")), "infrastructure");
    assert.deepEqual(recoveryCommandPolicy("projection-rebuild", "projection"), {
      causes: ["projection"],
      settlesLatch: true,
    });
    assert.equal(recoveryCommandPolicy("projection-rebuild", "data-shape"), null);
    assert.equal(recoveryCommandPolicy("projection-rebuild", "infrastructure"), null);
    assert.equal(recoveryCommandPolicy("ledger-migrate", "data-shape"), null);
    assert.equal(recoveryCommandPolicy("migrate-import", "data-shape"), null);
    assert.deepEqual(recoveryCommandPolicy("receipt-show", "infrastructure"), {
      causes: ["data-shape", "infrastructure"],
      settlesLatch: false,
    });
  });

  test("a runtime publication request names the queue head it waited behind", async () => {
    const repoId = "runtime-publication-queue-head",
      recoveryCalls = { count: 0 };
    provisionPolicyTestRepository(repoId);
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const context = runtimePublicationContext({
      repoId,
      causeClass: "infrastructure",
      recoveryCalls,
      cut: { status: "ready", watermark: 7, sourceRevision: 7 },
      revision: 7,
    });
    let releaseQueueHead!: () => void;
    const queueHeadGate = new Promise<void>((resolve) => {
        releaseQueueHead = resolve;
      }),
      headTurn = chainRepoCellWrite(context.tail, () => queueHeadGate, {
        queue: context.writeQueue,
        label: { command: "task-review-execution", requestId: "writer-request-head" },
      });
    context.tail = headTurn.then(
      () => undefined,
      () => undefined,
    );
    for (let turn = 0; turn < 20 && context.writeQueue.waiting[0]?.startedAtMs === undefined; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    const runtimeObservation: RepoCellQueueObservation = {
        label: { command: "runtime-run", requestId: "writer-request-runtime" },
      },
      runtimePublication = enqueueRuntimePublication(
        context,
        "runtime-run",
        { kind: "runtime-spawn", taskId: null },
        binding,
        () => ({ runtimeSessionId: "runtime_queued" }),
        runtimeObservation,
      );
    assert.deepEqual(runtimeObservation.head, {
      requestId: "writer-request-head",
      command: "task-review-execution",
      executingMs: 0,
    });
    releaseQueueHead();
    await runtimePublication;
    assert.equal(context.writeQueue.waiting.length, 0, "the runtime turn drains its queue entry");
  });

  test("an infrastructure latch admits only a local unbound runtime rescue on a complete cut", async () => {
    const repoId = "latched-runtime-rescue",
      recoveryCalls = { count: 0 },
      launches: string[] = [];
    provisionPolicyTestRepository(repoId);
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      context = runtimePublicationContext({
        repoId,
        causeClass: "infrastructure",
        recoveryCalls,
        cut: { status: "ready", watermark: 7, sourceRevision: 7 },
        revision: 7,
      });
    const receipt = await enqueueRuntimePublication(
      context,
      "runtime-run",
      { kind: "runtime-spawn", taskId: null },
      binding,
      (authorized) => {
        assert.equal(authorized.authorizationDecision?.outcome, "allowed");
        launches.push("runtime-session-recorded");
        return { runtimeSessionId: "runtime_rescue" };
      },
    );
    assert.equal(receipt.runtimeSessionId, "runtime_rescue");
    assert.deepEqual(launches, ["runtime-session-recorded"]);
    assert.equal(recoveryCalls.count, 0, "the rescue turn must not close the current writer/projection handles");

    const taskBound = runtimePublicationContext({
      repoId,
      causeClass: "infrastructure",
      recoveryCalls,
      cut: { status: "ready", watermark: 7, sourceRevision: 7 },
      revision: 7,
    });
    await assert.rejects(
      enqueueRuntimePublication(
        taskBound,
        "runtime-run",
        { kind: "runtime-spawn", taskId: "task_bound" },
        binding,
        () => {
          launches.push("task-bound-should-not-launch");
          return {};
        },
      ),
      (error: Error & { code?: string }) => error.code === "repo_unavailable",
    );
    assert.equal(launches.length, 1);
    assert.equal(recoveryCalls.count, 1, "task-bound dispatch stays on the normal recovery path");

    const projectionLatch = runtimePublicationContext({
      repoId,
      causeClass: "projection",
      recoveryCalls,
      cut: { status: "ready", watermark: 7, sourceRevision: 7 },
      revision: 7,
    });
    await assert.rejects(
      enqueueRuntimePublication(
        projectionLatch,
        "runtime-run",
        { kind: "runtime-spawn", taskId: null },
        binding,
        () => {
          launches.push("projection-should-not-launch");
          return {};
        },
      ),
      (error: Error & { code?: string }) => error.code === "repo_unavailable",
    );
    assert.equal(launches.length, 1);

    const laggingProjection = runtimePublicationContext({
      repoId,
      causeClass: "infrastructure",
      recoveryCalls,
      cut: { status: "ready", watermark: 6, sourceRevision: 7 },
      revision: 7,
    });
    await assert.rejects(
      enqueueRuntimePublication(
        laggingProjection,
        "runtime-run",
        { kind: "runtime-spawn", taskId: null },
        binding,
        () => {
          launches.push("lagging-projection-should-not-launch");
          return {};
        },
      ),
      (error: Error & { code?: string }) => error.code === "repo_unavailable",
    );
    assert.equal(launches.length, 1);
    assert.equal(recoveryCalls.count, 3, "an incomplete cut cannot use the rescue path");

    const uncertainRecovery = runtimePublicationContext({
      repoId,
      causeClass: "infrastructure",
      recoveryCalls,
      cut: { status: "ready", watermark: 7, sourceRevision: 7 },
      revision: 7,
      recoveryUncertain: true,
    });
    await assert.rejects(
      enqueueRuntimePublication(
        uncertainRecovery,
        "runtime-run",
        { kind: "runtime-spawn", taskId: null },
        binding,
        () => {
          launches.push("uncertain-recovery-should-not-launch");
          return {};
        },
      ),
      (error: Error & { code?: string }) => error.code === "repo_unavailable",
    );
    assert.equal(launches.length, 1);
  });

  test("Git event-layout corruption cannot revoke SQLite acceptance or reads", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-ignores-git-layout-"));
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      const repoId = workspaceId("sqlite-ignores-git-layout"),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      cell = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "sqlite-git-one",
      });
      const accepted = await cell.run(
        { kind: "task-create", taskId: "task_sqlite_truth", title: "SQLite truth" },
        binding,
      );
      assert.equal(accepted.outcome, "applied");
      await cell.close();
      cell = undefined;
      mkdirSync(path.join(rootDir, "harness/events"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness/events/legacy-flat.json"), "{}\n");
      git(rootDir, "add", "harness/events/legacy-flat.json");
      git(rootDir, "commit", "-qm", "corrupt retired Git event layout");
      git(rootDir, "update-ref", "refs/ha/canonical", "HEAD");
      cell = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "sqlite-git-two",
      });
      assert.equal(cell.status().state, "attached");
      const listed = await cell.run({ kind: "task-list" }, binding);
      assert.equal(listed.outcome, "applied", JSON.stringify(listed));
      assert.match(String(listed.evidence), /task_sqlite_truth/u);
      const receipt = await cell.run({ kind: "receipt-show", opId: accepted.opId }, binding);
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("SQLite malformed canonical rows fail closed during operator activation validation", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-invalid-activation-"));
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      const repoId = workspaceId("sqlite-invalid-activation"),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      cell = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "sqlite-invalid-one",
      });
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task_before_corruption", title: "Before" }, binding)).outcome,
        "applied",
      );
      await cell.close();
      cell = undefined;
      // The cached projection can serve a previously validated event cut without replaying old
      // event_json rows. Damage the active store itself to exercise attach's mandatory store probe.
      writeFileSync(path.join(rootDir, ".harness/store/generations/3/ledger.sqlite"), "not a SQLite database");
      await assert.rejects(
        () =>
          openGoldenBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "sqlite-invalid-reopen" }),
        /database|sqlite/iu,
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("projection rebuild is executable from a projection latch and settles it", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-latch-projection-rebuild-"));
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      cell = await openGoldenBootstrappedRepoCell({
        repoId: workspaceId("latch-projection-rebuild"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "latch-projection-rebuild-one",
      });
      assert.equal(
        (
          await cell.run(
            { kind: "task-create", taskId: "task_projection_rebuild", title: "Projection rebuild" },
            binding,
          )
        ).outcome,
        "applied",
      );
      await cell.close();
      cell = undefined;
      const cache = defaultLifecycleTaskProjectionPath(rootDir),
        db = new DatabaseSync(cache),
        original = String(
          (
            db.prepare("SELECT snapshot_json FROM task_snapshot WHERE task_id = ?").get("task_projection_rebuild") as {
              readonly snapshot_json: string;
            }
          ).snapshot_json,
        );
      const corrupted = JSON.parse(original) as { task: { schema: string } };
      corrupted.task.schema = "task/broken";
      db.prepare("UPDATE task_snapshot SET snapshot_json = ? WHERE task_id = ?").run(
        JSON.stringify(corrupted),
        "task_projection_rebuild",
      );
      db.close();
      cell = await openGoldenBootstrappedRepoCell({
        repoId: workspaceId("latch-projection-rebuild"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "latch-projection-rebuild-two",
      });
      const latched = await cell.run({ kind: "task-list" }, binding);
      assert.equal(latched.outcome, "op_rejected");
      assert.equal(cell.status().state, "unavailable");
      assert.equal(cell.status().causeClass, "projection");
      assert.equal(cell.status().projectionReadable, false);
      const blocked = await cell.run({ kind: "task-list" }, binding);
      assert.equal(blocked.code, "repo_unavailable");
      assert.deepEqual(blocked.diagnostic, { kind: "failure", code: "repo_unavailable" });
      const rebuilt = await cell.run({ kind: "projection-rebuild" }, binding);
      assert.equal(rebuilt.outcome, "applied", JSON.stringify(rebuilt));
      assert.equal(cell.status().state, "attached");
      await cell.close();
      cell = undefined;
      const repaired = new DatabaseSync(cache),
        rebuiltSnapshot = repaired
          .prepare("SELECT snapshot_json FROM task_snapshot WHERE task_id = ?")
          .get("task_projection_rebuild") as { readonly snapshot_json: string };
      assert.equal(rebuiltSnapshot.snapshot_json, original);
      repaired.close();
      cell = await openGoldenBootstrappedRepoCell({
        repoId: workspaceId("latch-projection-rebuild"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "latch-projection-rebuild-three",
      });
      assert.equal((await cell.run({ kind: "task-list" }, binding)).outcome, "applied");
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  for (const surface of ["cell", "writer"] as const)
    test(`${surface} publishes the replacement store cut after in-place latch recovery`, async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${surface}-recovered-cut-`)),
        repoId = workspaceId(`${surface}-recovered-cut`),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        statuses: RepoWriterStatusV1[] = [];
      let cell: RepoCell | undefined,
        writer: WriterSupervisor | undefined,
        failAfterCommit = false,
        workerCount = 0;
      try {
        initRepo(rootDir);
        provisionPolicyTestRepository(repoId);
        await settleSettingsEvent({ repoId, rootDir });
        const input = {
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: `${surface}-recovered-cut`,
          authorizationCenter: policyTestCenter,
          defaultWriterEpochFence: fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs")),
          killpoint: (point: string) => {
            if (point === "after_store_commit" && failAfterCommit) {
              failAfterCommit = false;
              throw new Error("lose response after SQLite acceptance");
            }
          },
        };
        if (surface === "cell") cell = await openRepoWriterCell(input, { close: async () => undefined } as never);
        else
          writer = await openWriterSupervisor(input, {
            createWorker: (url, options) => {
              workerCount += 1;
              const worker = new Worker(url, options);
              worker.on("message", (message: RepoWriterStatusV1) => {
                if (message.schema === "harness-repo-writer-status/v1") statuses.push(message);
              });
              return worker;
            },
          });
        const originalReplica = cell?.replica,
          cut = () => (cell ? cell.replica.ledgerCut() : writer!.ledgerCut()),
          status = () => (cell ? cell.status() : writer!.status()),
          run: RepoCell["run"] = (action, auth) =>
            cell ? cell.run(action, auth) : writer!.request<WriteReceipt>("run", { action }, auth),
          before = cut()!;
        failAfterCommit = true;
        const lost = await run(
          { kind: "task-create", taskId: "task_recovered_cut", title: "Accepted before latch" },
          binding,
        );
        assert.equal(lost.code, "publication_indeterminate", JSON.stringify(lost));
        assert.equal(status().state, "unavailable");
        const reader = makeTaskEventReader({ repoId, rootDir });
        let accepted: NonNullable<ReturnType<typeof reader.currentCut>>;
        try {
          accepted = reader.currentCut()!;
        } finally {
          await reader.drain();
        }
        assert.equal(accepted.revision, before.revision + 1, "the failed response still committed exactly one event");
        assert.notEqual(accepted.headDigest, before.headDigest);
        // This read recovers in place and has no receipt cut for the writer to reuse.
        const listed = await run({ kind: "task-list" }, binding);
        assert.equal(listed.outcome, "applied", JSON.stringify(listed));
        assert.equal("cut" in listed, false);
        assert.match(String(listed.evidence), /task_recovered_cut/u);
        assert.equal(status().state, "attached");
        assert.equal(status().ledgerRevision, accepted.revision);
        assert.deepEqual(cut(), accepted, "the public cut follows the replacement SQLite owner");
        if (cell) assert.notEqual(cell.replica, originalReplica);
        else {
          assert.equal(workerCount, 1, "recovery retains the writer process");
          assert.ok(statuses.some((message) => message.status?.state === "unavailable"));
          assert.ok(
            statuses.some((message) => message.kind === "cut" && message.ledgerCut?.headDigest === accepted.headDigest),
          );
        }
        t.diagnostic(JSON.stringify({ surface, before, accepted, recovered: cut(), workerCount }));
      } finally {
        await cell?.close();
        await writer?.close();
        removeTempRepository(rootDir);
      }
    });

  test("a queued write rechecks Cell state after close begins", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-cell-close-queue-"));
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      cell = await openGoldenBootstrappedRepoCell({
        repoId: workspaceId("cell-close-queue"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "cell-close-queue",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      const headBeforeClose = makeTaskEventReader({ repoId: "cell-close-queue", rootDir }).readHead();
      const pending = cell.run(
          { kind: "task-create", taskId: "task_must_not_publish", title: "Must not publish" },
          binding,
        ),
        closing = cell.close();
      const receipt = await pending;
      assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
      assert.equal(receipt.code, "repo_unavailable");
      await closing;
      cell = undefined;
      assert.deepEqual(makeTaskEventReader({ repoId: "cell-close-queue", rootDir }).readHead(), headBeforeClose);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test(
    "scheduled runtime settlements and task starts route to replacement handles after in-place latch recovery",
    { timeout: 90_000 },
    async (t) => {
      type StubProvider = {
        readonly dispatchId: string;
        readonly sessionId: string;
        readonly process: ReturnType<typeof spawn>;
        output?: (chunk: string) => void;
        exit?: (code: number | null) => void;
      };
      const parent = mkdtempSync(path.join(tmpdir(), "ha-cell-schedule-latch-recovery-")),
        rootDir = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        bare = path.join(parent, "remote.git"),
        repoId = workspaceId("cell-schedule-latch-recovery"),
        taskId = "task_after_latch",
        scheduleId = "schedule-after-latch",
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        providers: StubProvider[] = [],
        activityWaiters = new Set<() => void>(),
        wakeActivity = () => {
          for (const wake of activityWaiters) wake();
        },
        onActivity = (arrive: () => void) => {
          activityWaiters.add(arrive);
          return () => activityWaiters.delete(arrive);
        },
        stopStubProcess = async (child: ReturnType<typeof spawn>): Promise<void> => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
          if (child.pid && process.platform !== "win32") {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          } else {
            child.kill("SIGKILL");
          }
          await closed;
        };
      let cell: Awaited<ReturnType<typeof openRepoWriterCell>> | undefined,
        failAfterCommit = false;
      try {
        mkdirSync(rootDir);
        git(rootDir, "init", "-q", "-b", "main");
        git(rootDir, "config", "user.name", "Latch Recovery Test");
        git(rootDir, "config", "user.email", "latch-recovery@example.invalid");
        git(rootDir, "commit", "--allow-empty", "-qm", "base");
        git(parent, "init", "--bare", bare);
        git(rootDir, "remote", "add", "origin", bare);
        mkdirSync(path.join(rootDir, "harness"));
        writeFileSync(
          path.join(rootDir, "harness/harness.yaml"),
          "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  defaultVertical: software/coding\n  defaultPreset: standard-task\n  defaultProfile: baseline\n",
        );
        writeFileSync(path.join(rootDir, ".gitignore"), "harness/\n.harness/\n.worktrees/\n");
        git(rootDir, "add", ".gitignore");
        git(rootDir, "commit", "-qm", "test: fixture gitignore");

        provisionPolicyTestRepository(repoId);
        const runtimeInstances = () => [
            {
              schemaVersion: 2 as const,
              instanceId: "stub",
              name: "Stub",
              kindId: "codex" as const,
              installationId: "installation-stub",
              providerId: "openai" as const,
              models: ["stub-model"],
              defaultModel: "stub-model",
              enabled: true,
              permissionMode: "workspace-write" as const,
              codex: {},
              authMode: "subscription" as const,
              authState: "configured" as const,
              authReadiness: { status: "ready" as const, code: null, hint: null },
              isolationState: "enforced" as const,
            },
          ],
          fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs"));
        await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence, runtimeInstances: runtimeInstances() });

        const runtimeLaunch: RuntimeLauncher = (prepared, persistence) => {
          const child = spawn("git", ["hash-object", "--stdin"], {
            detached: true,
            stdio: ["pipe", "ignore", "ignore"],
          });
          if (!child.pid) throw new Error("stub runtime child did not expose a pid");
          const pid = child.pid;
          child.unref();
          let containmentRecorded = false;
          const markStopped = () => {
            if (containmentRecorded) return;
            containmentRecorded = true;
            recordStoppedFixtureContainment(persistence, pid);
          };
          child.once("exit", markStopped);
          const provider: StubProvider = {
            dispatchId: persistence.dispatchId,
            sessionId: prepared.args[0] ?? `provider-${persistence.dispatchId}`,
            process: child,
          };
          providers.push(provider);
          queueMicrotask(wakeActivity);
          return {
            pid,
            onOutput: (listener) => {
              provider.output = listener;
              queueMicrotask(() =>
                listener(JSON.stringify({ type: "thread.started", thread_id: provider.sessionId }) + "\n"),
              );
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              provider.exit = listener;
            },
            terminate: () => {
              void stopStubProcess(child).then(markStopped);
            },
            terminateTree: async () => {
              await stopStubProcess(child);
              markStopped();
            },
          };
        };

        cell = await openRepoWriterCell(
          {
            repoId,
            rootDir: canonicalRoot(rootDir),
            ownerId: "cell-squad-latch-recovery",
            identitySession: async () => binding.identityAuthorization.session,
            authorizationCenter: policyTestCenter,
            defaultWriterEpochFence: fence,
            runtimeDaemonRoute: {
              userRoot,
              daemonId: "test",
              endpoint: path.join(parent, "socket"),
            },
            runtimeInstances,
            prepareRuntimeLaunch: async (instanceId, request) => ({
              definition: {
                schema: "agent-definition-snapshot/v1",
                configVersion: 1,
                instanceId,
                installationId: "installation-stub",
                kindId: "codex",
                providerId: "openai",
                model: "stub-model",
                reasoningEffort: null,
                endpointKind: "official",
                baseUrlHash: null,
                authMode: "subscription",
              },
              installation: {
                installationId: "installation-stub",
                kindId: "codex",
                executablePath: "/fixture/stub",
                version: "1.0.0",
                observedAt: "2026-11-20T00:00:00.000Z",
              },
              executablePath: "/fixture/stub",
              args: request.providerSessionId ? [request.providerSessionId] : [],
              env: process.env,
              cwd: request.cwd,
              prompt: request.prompt,
            }),
            runtimeLaunch,
            onRuntimeOutcome: () => {
              wakeActivity();
            },
            killpoint: (point: string) => {
              if (point === "after_store_commit" && failAfterCommit) {
                failAfterCommit = false;
                throw new Error("lose response after SQLite acceptance");
              }
            },
          },
          { close: async () => undefined } as never,
        );

        const finishProvider = async (dispatchId: string, text: string) => {
          const provider = await waitForArrival(
            () => providers.find((entry) => entry.dispatchId === dispatchId && entry.output && entry.exit) ?? null,
            onActivity,
          );
          const events = [
            { type: "item.completed", item: { id: "result", type: "agent_message", text } },
            { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
          ];
          provider.output!(events.map((event) => JSON.stringify(event) + "\n").join(""));
          await stopStubProcess(provider.process);
          appendRuntimeWorkerRecord(rootDir, dispatchId, {
            kind: "process_exit",
            occurredAt: new Date().toISOString(),
            exitCode: 0,
            signal: null,
          });
          provider.exit!(0);
        };
        const until = <T>(read: () => T | null | Promise<T | null>, label: string): Promise<T> =>
          waitForArrival(async () => {
            await cell!.settlePendingMaterialization(label);
            return read();
          }, onActivity);

        for (const [id, role] of [["one", "worker"]] as const) {
          const receipt = await cell.run(
            {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id,
                name: id,
                role,
                instructions: "Perform the assigned role.",
                runtimes: [{ type: "codex" }],
              },
            },
            binding,
          );
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        }

        // Start a scheduled agent occurrence before the latch so its post-recovery terminal
        // settlement must execute against the replacement entityActionExecutor/store/projection.
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-create",
                scheduleId,
                name: "Scheduled Agent Before Latch",
                mode: "detect",
                everyMs: 300_000,
                agentId: "one",
                mission: "Verify schedule settlement after in-place latch recovery.",
                idempotencyKey: "create-schedule-before-latch",
              },
              binding,
            )
          ).outcome,
          "applied",
        );
        const scheduled = await cell.run(
          { kind: "schedule-run-now", scheduleId, idempotencyKey: "run-schedule-before-latch" },
          binding,
        );
        assert.equal(scheduled.outcome, "applied", JSON.stringify(scheduled));
        const scheduledDispatchId = providers.at(-1)?.dispatchId;
        assert.ok(
          scheduledDispatchId,
          `the schedule launched a durable runtime: ${JSON.stringify({ scheduled, dispatchIds: providers.map(({ dispatchId }) => dispatchId) })}`,
        );

        const createdTask = await cell.run(
          { kind: "task-create", taskId, title: "Task start after latch recovery", presetId: "docs-task" },
          binding,
        );
        assert.equal(createdTask.outcome, "applied", JSON.stringify(createdTask));
        await waitForFixturePublication(cell as unknown as RepoCell, createdTask.opId, binding);
        await realizeTaskPlanFixture(
          rootDir,
          String((createdTask as Record<string, unknown>).packagePath),
          (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
        );

        const originalReplica = cell.replica;
        failAfterCommit = true;
        const lost = await cell.run(
          { kind: "task-create", taskId: "task_latch_before_start", title: "Triggers in-place latch" },
          binding,
        );
        assert.equal(lost.code, "publication_indeterminate", JSON.stringify(lost));
        assert.equal(cell.status().state, "unavailable");

        // Directly invoke task-start on the latched cell: attemptRecovery closes the initial SQLite
        // handles in place and rebinds the replacement core before executing the command.
        const started = await cell.run({ kind: "task-start", taskId }, binding);
        assert.equal(cell.status().state, "attached");
        assert.notEqual(cell.replica, originalReplica, "in-place recovery replaced the initial ledger core");
        assert.equal(started.outcome, "applied", JSON.stringify(started));

        // Settle the pre-latch scheduled agent occurrence through the replacement entityActionExecutor.
        await finishProvider(scheduledDispatchId, "Scheduled run finished.\n\nHARNESS-OUTCOME: succeeded");
        const settledSchedule = await until(async () => {
          const shown = (await cell!.run({ kind: "schedule-show", scheduleId }, binding)) as unknown as {
            readonly schedule?: {
              readonly status: {
                readonly activeRun: unknown;
                readonly lastRun?: { readonly outcome: string } | null;
              };
            };
          };
          return shown.schedule?.status.activeRun === null ? shown.schedule.status : null;
        }, "scheduled agent occurrence settlement");
        assert.equal(settledSchedule.lastRun?.outcome, "succeeded");
        t.diagnostic(JSON.stringify({ taskId, settledSchedule }));
      } finally {
        await Promise.all(providers.map((provider) => stopStubProcess(provider.process)));
        await cell?.close();
        removeTempRepository(parent);
      }
    },
  );

  function initRepo(rootDir: string): void {
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
  }

  function runtimePublicationContext(input: {
    readonly repoId: string;
    readonly causeClass: "infrastructure" | "projection";
    readonly recoveryCalls: { count: number };
    readonly cut: { readonly status: "ready" | "pending"; readonly watermark: number; readonly sourceRevision: number };
    readonly revision: number;
    readonly recoveryUncertain?: boolean;
  }): RepoCellApiContext {
    const activeWriter = { workspaceId: input.repoId, generation: 1, ownerId: "latch-rescue-test" };
    return {
      mode: "local",
      state: "unavailable",
      recoveryUncertain: input.recoveryUncertain ?? false,
      causeClass: input.causeClass,
      queueDepth: 0,
      tail: Promise.resolve(),
      writeQueue: { waiting: [], nowMs: () => 0 },
      activeWriter,
      writerToken: bindWriterGenerationToken(activeWriter),
      activeWriterEpochFence: null,
      activeWriterEpochFenceDescriptor: null,
      input: { repoId: input.repoId },
      projection: { readCut: () => input.cut },
      store: { readHead: () => ({ revision: input.revision }) },
      replica: { kick: () => undefined },
      now: () => "2026-10-21T00:00:00.000Z",
      operationId: () => "runtime-rescue-operation",
      attemptRecovery: async () => {
        input.recoveryCalls.count += 1;
      },
      cellCodedError,
      latched: () => "fixture is latched",
    } as unknown as RepoCellApiContext;
  }

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
}

// --- Consolidated from repo-read-isolation.integration.test.ts ---
{
  type RepoCell = RepoCell_2;
  async function waitStarted(barrier: Int32Array, count: number): Promise<void> {
    for (let observed = Atomics.load(barrier, 1); observed < count; observed = Atomics.load(barrier, 1))
      await Atomics.waitAsync(barrier, 1, observed).value;
  }

  async function assertFullQueueAvailable(repoId: string, root: string): Promise<void> {
    const live = openRepoReadClient({ repoId: repoId as never, rootDir: root as never, ownerId: "queue-probe" });
    const admission = new AbortController();
    try {
      const probes = Array.from({ length: REPO_READ_QUEUE_LIMIT + 1 }, () =>
        live
          .request("read", ["repo.workspace.summary.read", {}], undefined, admission.signal)
          .catch((error: { readonly code?: string }) => error.code),
      );
      admission.abort();
      const codes = await Promise.all(probes);
      assert.equal(codes.filter((code) => code === "read_aborted").length, REPO_READ_QUEUE_LIMIT);
      assert.equal(codes.filter((code) => code === "read_overloaded").length, 1);
    } finally {
      await live.close();
    }
  }

  test(
    "slow reads occupy a bounded pool while status, hello and writes remain responsive",
    { timeout: 60_000 },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-read-isolation-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "read-isolation",
        barrier = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
      initIngressRepo(root, process.getuid?.() ?? 0);
      signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
      registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
      let workers = 0;
      let onReadIssued: (() => void) | undefined;
      let cellForFleet: RepoCell;
      const doctorInitial = Promise.withResolvers<void>(),
        doctorContinue = Promise.withResolvers<void>(),
        doctorConnection = new AbortController();
      const host = await openDaemonHost({
        daemonId: "read-isolation",
        userRoot,
        openCell: async (input) => {
          const cell = await openRepoCellProxy(input, {
            createReadWorker: (_url, options) => {
              workers++;
              return new Worker(new URL("./fixtures/read-barrier-worker.ts", import.meta.url), {
                ...options,
                workerData: { ...options.workerData, barrier: barrier.buffer },
              });
            },
          });
          cellForFleet = cell;
          const { read, readHomeSummary, run } = cell;
          const trackedRead: typeof read = (...args) => {
            const result = read(...args);
            onReadIssued?.();
            return result;
          };
          const trackedReadHomeSummary: typeof readHomeSummary = (...args) => {
            const result = readHomeSummary(...args);
            onReadIssued?.();
            return result;
          };
          const trackedRun: typeof run = async (...args) => {
            const receipt = await run(...args);
            if (args[0].kind === "doctor-health") {
              doctorInitial.resolve();
              await doctorContinue.promise;
            }
            return receipt;
          };
          return Object.assign(cell, { read: trackedRead, readHomeSummary: trackedReadHomeSummary, run: trackedRun });
        },
      });
      const auth = { transportKind: "unix-socket" as const };
      const pending: Promise<unknown>[] = [];
      try {
        await host.attachmentsSettled();
        // Use an uncached cell.read method (repo.settings.read merges local settings.local.json) so
        // concurrent barrier-saturation probes enter the physical read-worker pool instead of coalescing
        // in the daemon host watermark read cache.
        await rpc(host, auth, "repo.settings.read", { repo: { repoId } });
        const doctor = rpc(host, { ...auth, connectionSignal: doctorConnection.signal }, "repo.task.read", {
          repo: { repoId },
          payload: { action: { kind: "doctor-health" } },
        });
        pending.push(doctor);
        await Promise.race([doctorInitial.promise, doctor.then((reply) => assert.fail(JSON.stringify(reply)))]);
        Atomics.store(barrier, 0, 1);
        for (let index = 0; index < REPO_READ_WORKERS; index++)
          pending.push(rpc(host, auth, "repo.settings.read", { repo: { repoId } }));
        await waitStarted(barrier, REPO_READ_WORKERS);
        assert.equal(workers, REPO_READ_WORKERS);
        const status: number[] = [],
          hello: number[] = [],
          writes: number[] = [];
        for (let sample = 0; sample < 20; sample++) {
          let start = performance.now();
          const result = await rpc(host, auth, "daemon.status", {});
          assert.equal(result.pid, process.pid);
          status.push(performance.now() - start);
          start = performance.now();
          const server = createJsonRpcProtocolServer({
            host,
            build: { commit: null },
            authContext: auth,
            emit: async () => undefined,
          });
          const greeting = await server.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "protocol.hello",
            params: { protocolVersion: currentDaemonProtocolVersion },
          });
          assert.ok(greeting && !Array.isArray(greeting) && "result" in greeting);
          server.close();
          hello.push(performance.now() - start);
          start = performance.now();
          const written = await rpc(host, auth, "repo.task.create", {
            repo: { repoId },
            payload: { title: `During slow read ${sample}`, presetId: "standard-task" },
          });
          assert.equal(written.outcome, "applied", JSON.stringify(written));
          writes.push(performance.now() - start);
          assert.equal(Atomics.load(barrier, 2), 0, "all probes completed before releasing the readers");
        }
        const metrics = { statusP99: p99(status), helloP99: p99(hello), writeP99: p99(writes) };
        assertPerformanceBudget(metrics.statusP99, 1000, JSON.stringify(metrics));
        assertPerformanceBudget(metrics.helloP99, 1000, JSON.stringify(metrics));
        t.diagnostic(JSON.stringify(metrics));
        await t.test("a disconnect cancels doctor health's queued settings read after its initial result", async () => {
          const issued = Promise.withResolvers<void>();
          onReadIssued = () => {
            doctorConnection.abort();
            issued.resolve();
          };
          doctorContinue.resolve();
          try {
            await Promise.race([issued.promise, doctor.then((reply) => assert.fail(JSON.stringify(reply)))]);
            await assertFullQueueAvailable(repoId, root);
            const result = await doctor;
            assert.equal(result.outcome, "op_rejected", JSON.stringify(result));
            assert.equal(result.code, "read_aborted");
            assert.equal(Atomics.load(barrier, 1), REPO_READ_WORKERS);
          } finally {
            onReadIssued = undefined;
          }
        });
        await t.test(
          "a disconnected home overview frees its single summary read before a reader becomes idle",
          async () => {
            const disconnected = new AbortController(),
              issued = Promise.withResolvers<void>();
            let remaining = 1;
            onReadIssued = () => {
              if (--remaining === 0) issued.resolve();
            };
            try {
              pending.push(rpc(host, { ...auth, connectionSignal: disconnected.signal }, "daemon.gui.home.read", {}));
              await issued.promise;
              disconnected.abort();
              await assertFullQueueAvailable(repoId, root);
              assert.equal(Atomics.load(barrier, 1), REPO_READ_WORKERS);
            } finally {
              onReadIssued = undefined;
              disconnected.abort();
            }
          },
        );
        await t.test("Fleet operational reads release queue slots on client disconnect", async () => {
          const realCell = cellForFleet!;
          const nodePrincipal = { personId: "person-owner", nodeId: "node-one" };
          const binding: RepoCellBinding = {
            actor: { principal: { personId: nodePrincipal.personId }, executor: null },
            source: { kind: "node", nodeId: nodePrincipal.nodeId },
          };
          for (const phase of ["settings", "lifecycle", "assignments", "dispatch"] as const) {
            const disconnected = new AbortController(),
              issued = Promise.withResolvers<void>();
            const fleetAuth = {
              transportKind: "fleet-tls" as const,
              nodePrincipal,
              connectionSignal: disconnected.signal,
            };
            const afterSubmitting = <T>(request: Promise<T>): Promise<T> => {
              disconnected.abort();
              issued.resolve();
              return request;
            };
            const cell = {
              ...realCell,
              read: (...args: Parameters<RepoCell["read"]>) =>
                phase === "settings" ? afterSubmitting(realCell.read(...args)) : Promise.resolve({}),
              readDispatchLifecycle: (...args: Parameters<RepoCell["readDispatchLifecycle"]>) =>
                afterSubmitting(realCell.readDispatchLifecycle(...args)),
              readNodeAutoClaimAssignments: (...args: Parameters<RepoCell["readNodeAutoClaimAssignments"]>) =>
                afterSubmitting(realCell.readNodeAutoClaimAssignments(...args)),
              readNodeAutoDispatchCandidates: (
                ...args: Parameters<NonNullable<RepoCell["readNodeAutoDispatchCandidates"]>>
              ) => afterSubmitting(realCell.readNodeAutoDispatchCandidates!(...args)),
            };
            const api = createDaemonHostRepositoryApi({
              cells: new Map([[repoId, cell]]),
              binding: async () => binding,
              now: () => new Date().toISOString(),
            } as unknown as DaemonHostApiContext);
            const request =
              phase === "dispatch"
                ? api.readNodeAutoDispatchCandidates(repoId, fleetAuth)
                : phase === "assignments"
                  ? api.readNodeAutoClaimCandidates(repoId, fleetAuth)
                  : api.readDispatchLifecycle(repoId, { by: "dispatch", dispatchIds: ["dispatch-fixture"] }, fleetAuth);
            const rejected = assert.rejects(request, { code: "read_aborted" }, phase);
            pending.push(rejected);
            await Promise.race([issued.promise, rejected]);
            await assertFullQueueAvailable(repoId, root);
            await rejected;
          }
        });
        await t.test("disconnect frees a full queue for a live client while every worker is still busy", async () => {
          const overload = Promise.withResolvers<void>(),
            input = new PassThrough(),
            output = new PassThrough(),
            hello = {
              jsonrpc: "2.0" as const,
              id: 0,
              method: "protocol.hello",
              params: { protocolVersion: currentDaemonProtocolVersion },
            },
            batch = Array.from({ length: REPO_READ_QUEUE_LIMIT + 1 }, (_, index) => ({
              jsonrpc: "2.0" as const,
              id: index + 1,
              method: "repo.settings.read",
              params: { repo: { repoId } },
            }));
          let written = "";
          output.setEncoding("utf8").on("data", (chunk: string) => {
            written += chunk;
          });
          const connection = serveJsonRpcStream({
            input,
            output,
            transportKind: "unix-socket",
            authContext: auth,
            createProtocolServer: (authContext, emit, connectionId, connectionSignal) =>
              createJsonRpcProtocolServer({
                host,
                build: { commit: null },
                authContext: { ...authContext, connectionSignal },
                emit,
                connectionId,
                recordTraffic: ({ code }) => {
                  if (code === "read_overloaded") overload.resolve();
                },
              }),
          });
          const live = createJsonRpcProtocolServer({
            host,
            build: { commit: null },
            authContext: auth,
            emit: async () => undefined,
          });
          try {
            input.write(JSON.stringify(hello) + "\n" + JSON.stringify(batch) + "\n");
            await overload.promise;
            const queueProbe = openRepoReadClient({
              repoId: repoId as never,
              rootDir: root as never,
              ownerId: "queue-test",
            });
            try {
              await assert.rejects(queueProbe.request("read", ["repo.workspace.summary.read", {}]), {
                code: "read_overloaded",
                data: { retryable: true },
              });
            } finally {
              await queueProbe.close();
            }
            const disconnected = once(input, "close");
            input.destroy();
            await disconnected;
            await connection.close();
            assert.deepEqual(
              written
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line).id),
              [hello.id],
              "the transport drops the disconnected client's entire late reply",
            );
            await live.handle(hello);
            const issued = Promise.withResolvers<void>();
            let remaining = batch.length;
            onReadIssued = () => {
              if (--remaining === 0) issued.resolve();
            };
            const results = live.handle(batch);
            pending.push(results);
            await issued.promise;
            assert.equal(
              Atomics.load(barrier, 1),
              REPO_READ_WORKERS,
              "all four workers are still in their original reads",
            );
            Atomics.store(barrier, 2, 1);
            Atomics.notify(barrier, 2);
            const responses = await results;
            assert.ok(Array.isArray(responses));
            const replies = responses.map((response) => {
              assert.ok("result" in response && isJsonObject(response.result));
              return response.result;
            });
            const admitted = replies.filter((reply) => reply.ok === true);
            assert.equal(admitted.length, REPO_READ_QUEUE_LIMIT, "the live client can fill all newly free queue slots");
            const refused = replies.filter((reply) => reply.code === "read_overloaded");
            assert.equal(refused.length, 1);
            assert.match(String(refused[0]!.rejectionExplanation), /retry/u);
            assert.equal(
              Atomics.load(barrier, 1),
              REPO_READ_WORKERS + REPO_READ_QUEUE_LIMIT,
              "abandoned reads never start",
            );
            assert.equal(workers, REPO_READ_WORKERS);
            await Promise.all(pending);
          } finally {
            onReadIssued = undefined;
            Atomics.store(barrier, 2, 1);
            Atomics.notify(barrier, 2);
            live.close();
            await connection.close();
          }
        });
      } finally {
        doctorConnection.abort();
        doctorContinue.resolve();
        Atomics.store(barrier, 2, 1);
        Atomics.notify(barrier, 2);
        await Promise.allSettled(pending);
        await host.close();
        removeTempRepository(parent);
      }
    },
  );
  function p99(values: readonly number[]): number {
    return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.99) - 1]!;
  }

  test("read clients without a physical worker context reuse workers across repository owners", async () => {
    let workers = 0;
    const factory = () => {
      workers++;
      return new Worker(
        `const {parentPort} = require('node:worker_threads');
      parentPort.postMessage({schema: 'harness-repo-writer-status/v1', protocolVersion: 1, kind: 'attach-progress'});
      parentPort.on('message', request => parentPort.postMessage({
        requestId: request.requestId, outcome: 'ok', value: request.payload.config.repoId
      }));`,
        { eval: true },
      );
    };
    const clients = ["one", "two"].map((repoId) =>
      openRepoReadClient({ repoId: repoId as never, rootDir: "/unused" as never, ownerId: repoId }, factory),
    );
    try {
      for (let n = 0; n < 6; n++) assert.equal(await clients[n % 2]!.request("probe", []), n % 2 === 0 ? "one" : "two");
      assert.equal(workers, 1, "alternating owners must not cold-start a worker for every read");
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test("closing a real reader releases SQLite handles before reusing its isolate at the same root", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-reader-release-")),
      repoId = "reader-release",
      handles = new Int32Array(new SharedArrayBuffer(8)),
      workers: Worker[] = [],
      timings: number[] = [];
    initIngressRepo(root, process.getuid?.() ?? 0);
    const input = { repoId: repoId as never, rootDir: root as never, ownerId: "release-test" },
      factory: import("../src/daemon-host/repo-read-pool.ts").RepoReadWorkerFactory = (_url, options) => {
        const worker = new Worker(new URL("./fixtures/read-handle-worker.ts", import.meta.url), {
          ...options,
          workerData: { ...options.workerData, handles: handles.buffer },
        });
        workers.push(worker);
        return worker;
      };
    // The reader consumes a completed projection; seeding only the canonical event
    // store does not build it. Attach and drain the real writer before opening readers.
    await (await openBootstrappedRepoCell(input)).close();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = openRepoReadClient(input, factory);
        try {
          const started = performance.now();
          assert.ok(await client.request("readEventWitness", [1]));
          timings.push(performance.now() - started);
          await client.request("observeTail", [{ kind: "events", direction: "history" }]);
          assert.ok(Atomics.load(handles, 0) > Atomics.load(handles, 1), "the real read must open a connection");
        } finally {
          await client.close();
        }
        assert.equal(Atomics.load(handles, 0), Atomics.load(handles, 1), "close resolves after native handles close");
        assert.equal(workers.length, 1, "the next client at the same root reuses the isolate");
        assert.ok(workers[0]!.threadId > 0, "the worker remains alive after releasing its connections");
      }
      // Bounded per-worker SQLite LRU (dec_25C40712521008951E7EBDF56B/CH1): two open clients at
      // the same root coexist in the isolate; closing `first` releases its native handles via
      // targeted closeReader even after `second` used the slot, while `second` continues working
      // on the retained isolate and drains cleanly on `second.close()`.
      const first = openRepoReadClient(input, factory),
        second = openRepoReadClient(input, factory);
      try {
        assert.ok(await first.request("readEventWitness", [1]));
        assert.ok(await second.request("readEventWitness", [1]));
        const closedBeforeFirstClose = Atomics.load(handles, 1);
        await first.close();
        assert.ok(
          Atomics.load(handles, 1) > closedBeforeFirstClose,
          "closing the first client must release its native handles even after another client used the slot",
        );
        assert.ok(
          await second.request("readEventWitness", [1]),
          "closing the first client must leave the second open client usable on the retained isolate",
        );
        assert.equal(workers.length, 1, "same-root clients retain the compatible isolate");
      } finally {
        await Promise.all([first.close(), second.close()]);
      }
      assert.equal(Atomics.load(handles, 0), Atomics.load(handles, 1), "both clients drain every native handle");
      removeTempRepository(root);
      t.diagnostic(`native reader handles opened=${Atomics.load(handles, 0)} closed=${Atomics.load(handles, 1)}`);
      t.diagnostic(`reader first-query ms: cold=${timings[0]!.toFixed(1)} warm=${timings[1]!.toFixed(1)}`);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      removeTempRepository(root);
    }
  });
}

// --- Consolidated from repo-read-p99.integration.test.ts ---
{
  test(
    "paired socket p99 detects the same slow read on the entry thread and passes in the read pool",
    { timeout: 900_000 },
    async (t) => {
      const sourceRoot = process.env.FLEET_STRESS_READ_FROZEN_ROOT;
      const frozenRoot = sourceRoot ? mkdtempSync(path.join(tmpdir(), "ha-read-frozen-")) : undefined;
      try {
        if (frozenRoot) {
          copyHarnessLedgerWithCow(path.join(sourceRoot!, "harness"), path.join(frozenRoot, "harness"));
          copyHarnessRuntimeLedgerWithCow(sourceRoot!, frozenRoot);
          const snapshot = new DatabaseSync(path.join(frozenRoot, ".harness/cache/task.sqlite"), { readOnly: true });
          try {
            t.diagnostic(
              `frozen-shape=${JSON.stringify({ tasks: snapshot.prepare("SELECT count(*) AS n FROM task_snapshot").get()!.n, documents: snapshot.prepare("SELECT count(*) AS n FROM document").get()!.n, relations: snapshot.prepare("SELECT count(*) AS n FROM relation_edge").get()!.n })}`,
            );
          } finally {
            snapshot.close();
          }
        }
        const after = await measure(false, frozenRoot),
          // The writer has its own Git/fsync cost. Calibrate the negative-control window
          // from that observed cost rather than making a one-second write SLO part of this proof.
          slowReadMs = Math.max(frozenRoot ? 10_000 : 1_000, Math.ceil(after.write! * 2)),
          before = await measure(true, frozenRoot, slowReadMs);
        t.diagnostic(
          `paired-read-p99=${JSON.stringify({ samples: frozenRoot ? 5 : 20, slowReadMs, before, after, negativeControl: "responsiveness assertion rejected entry-thread reads" })}`,
        );
        if (performanceBudgetsEnabled()) {
          const responsive = (metrics: Record<string, number>) => {
            assertPerformanceBudget(metrics.status!, 500, JSON.stringify(metrics));
            assertPerformanceBudget(metrics.hello!, 500, JSON.stringify(metrics));
          };
          assert.throws(() => responsive(before), { code: "ERR_ASSERTION" });
          responsive(after);
          assert.ok(after.write! < before.write!, JSON.stringify({ before, after }));
        }
        assert.equal(before.readTimeouts, frozenRoot ? 5 : 20);
        assert.equal(after.readTimeouts, 0, "all probes, including writes, must finish before releasing the slow read");
      } finally {
        if (frozenRoot) removeTempRepository(frozenRoot);
      }
    },
  );

  async function measure(entryThread: boolean, frozenRoot?: string, slowReadMs = 0): Promise<Record<string, number>> {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-read-p99-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = frozenRoot ? "canonical" : "read-p99",
      daemonId = "read-p99",
      endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      barrier = new Int32Array(new SharedArrayBuffer(6 * Int32Array.BYTES_PER_ELEMENT));
    Atomics.store(barrier, 4, slowReadMs);
    initIngressRepo(root, process.getuid?.() ?? 0);
    if (frozenRoot) {
      removeTempRepository(path.join(root, "harness"));
      copyHarnessLedgerWithCow(path.join(frozenRoot, "harness"), path.join(root, "harness"));
      cpSync(path.join(frozenRoot, ".harness"), path.join(root, ".harness"), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE_FORCE,
      });
    }
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    const registration = { canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false };
    // A canonical snapshot already contains settings. The seed helper enumerates the ledger
    // and would measure fixture setup rather than the daemon's independent read boundary.
    if (frozenRoot) registerDaemonRepo(registration);
    else registerBootstrappedDaemonRepo(registration);
    const host = await openDaemonHost({
      daemonId,
      userRoot,
      openCell: async (input) => {
        const cell = await openRepoCellProxy(input, {
          createReadWorker: (_url, options) =>
            new Worker(new URL("./fixtures/read-p99-worker.ts", import.meta.url), {
              ...options,
              workerData: { ...options.workerData, barrier: barrier.buffer },
            }),
        });
        if (!entryThread) return cell;
        const reader = makeRepoReadRuntime(input);
        return {
          ...cell,
          read: async (method, payload, binding) => {
            holdRead(barrier);
            return reader.read(method, payload, binding) as never;
          },
          close: async () => {
            await reader.close();
            await cell.close();
          },
        };
      },
    });
    const transport = createUnixSocketTransportServer({
      daemonId,
      socketPath: endpoint,
      createProtocolServer: (authContext, emit) =>
        createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
    });
    let probe: Worker | undefined;
    try {
      await transport.start();
      await host.attachmentsSettled();
      // Use uncached repo.settings.read so each paired slow-read sample enters the read-worker
      // barrier instead of being served from the daemon host watermark read cache.
      await rpc(host, { transportKind: "unix-socket" }, "repo.settings.read", { repo: { repoId } });
      probe = new Worker(new URL("./fixtures/read-p99-probe-worker.ts", import.meta.url), {
        workerData: { endpoint, repoId, samples: frozenRoot ? 5 : 20, barrier: barrier.buffer },
      });
      const result = new Promise<Record<string, number[]>>((resolve, reject) => {
        probe!.on("message", (message) => {
          if (message.type === "result") resolve(message.measurements);
        });
        probe!.on("error", reject);
      });
      await once(probe, "message");
      for (let sequence = 1; sequence <= (frozenRoot ? 5 : 20); sequence++) {
        Atomics.store(barrier, 0, sequence);
        await rpc(host, { transportKind: "unix-socket" }, "repo.settings.read", { repo: { repoId } });
        while (Atomics.load(barrier, 3) < sequence) await Atomics.waitAsync(barrier, 3, sequence - 1).value;
      }
      const metrics = Object.fromEntries(
        Object.entries(await result).map(([name, values]) => [
          name,
          [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.99) - 1]!,
        ]),
      );
      return { ...metrics, readTimeouts: Atomics.load(barrier, 5) };
    } finally {
      await probe?.terminate();
      await transport.stop();
      await host.close();
      removeTempRepository(parent);
    }
  }
}

// --- Consolidated from repo-read-replica-pin.integration.test.ts ---
{
  test(
    "a query worker pins its generation in the receiver owner until the read completes",
    { timeout: 120_000 },
    async (t) => {
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true),
        userRoot = path.join(f.root, "pin-user"),
        viewRoot = path.join(f.root, "pin-view"),
        rootDir = path.join(f.root, "query-edge"),
        barrier = new Int32Array(new SharedArrayBuffer(12));
      assert.equal(
        (await f.command("center-node", { kind: "task-create", taskId: "pin-task", title: "Pinned" })).outcome,
        "applied",
      );
      await catchUpReplica({ ...f.peer("node-one"), viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
      await f.center.close();
      await f.closeHost(f.host);
      mkdirSync(rootDir);
      writeFleetEdgeConfig(userRoot, "lease-repo", {
        repoId: "lease-repo",
        host: "127.0.0.1",
        port: f.center.port,
        caPath: path.join(f.root, "tls.crt"),
        nodeId: "node-one",
        credential: "secret-node-one",
        viewRoot,
        quotaBytes: 64 * 1024 * 1024,
      });
      const client = openRepoReadClient(
        {
          repoId: "lease-repo" as never,
          rootDir: rootDir as never,
          userRoot,
          ownerId: "pin-test",
          mode: "remote-edge",
        },
        (_url, options) =>
          new Worker(new URL("./fixtures/replica-read-pin-worker.ts", import.meta.url), {
            ...options,
            workerData: { ...options.workerData, barrier: barrier.buffer },
          }),
      );
      const viewDir = path.join(viewRoot, "repos", "lease-repo", "views", "node-one"),
        before = readReplicaGeneration(viewDir)!,
        pointer = path.join(viewDir, "current.json"),
        next = { ...JSON.parse(readFileSync(pointer, "utf8")), id: "replacement" };
      cpSync(before.rootDir, path.join(viewDir, "generations", next.id), { recursive: true });
      Atomics.store(barrier, 0, 1);
      const pending = client.request<{ rows: { taskId: string }[] }>("read", ["repo.tasks.list", {}], {
        actor: { principal: { personId: "person-one" }, executor: null },
        source: "local",
      });
      // Attach a rejection handler while the assertion owns the paused read.
      const settled = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      try {
        while (Atomics.load(barrier, 1) === 0) await Atomics.waitAsync(barrier, 1, 0).value;
        writeFileSync(pointer, JSON.stringify(next));
        replicaGenerationReaders(viewDir).collect();
        assert.equal(existsSync(before.rootDir), true, "receiver collection must see the query worker's pin");
        const controller = new AbortController(),
          replacement = readReplicaGeneration(viewDir)!,
          latest = { ...next, id: "latest" };
        cpSync(replacement.rootDir, path.join(viewDir, "generations", latest.id), { recursive: true });
        const queued = client.request("read", ["repo.tasks.list", {}], undefined, controller.signal),
          cancelled = assert.rejects(queued, { code: "read_aborted" });
        writeFileSync(pointer, JSON.stringify(latest));
        replicaGenerationReaders(viewDir).collect();
        assert.equal(existsSync(replacement.rootDir), true, "the queued read pins its own generation");
        controller.abort();
        assert.equal(existsSync(replacement.rootDir), false, "aborting the queued read releases its pin immediately");
        assert.equal(existsSync(before.rootDir), true, "the in-flight read still owns its pin");
        await cancelled;
        Atomics.store(barrier, 2, 1);
        Atomics.notify(barrier, 2);
        assert.deepEqual(
          (await pending).rows.map((row) => row.taskId),
          ["pin-task"],
        );
        assert.equal(existsSync(before.rootDir), false, "the last completed read releases the superseded generation");
      } finally {
        Atomics.store(barrier, 2, 1);
        Atomics.notify(barrier, 2);
        await settled;
        await client.close();
      }
    },
  );

  test(
    "rows and cut share one snapshot while the receiver advances the same generation",
    { timeout: 120_000 },
    async (t) => {
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true),
        userRoot = path.join(f.root, "cut-user"),
        viewRoot = path.join(f.root, "cut-view"),
        rootDir = path.join(f.root, "cut-edge"),
        barrier = new Int32Array(new SharedArrayBuffer(12));
      assert.equal(
        (await f.command("center-node", { kind: "task-create", taskId: "cut-before", title: "Before" })).outcome,
        "applied",
      );
      await catchUpReplica({ ...f.peer("node-one"), viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
      const viewDir = path.join(viewRoot, "repos", "lease-repo", "views", "node-one"),
        before = readReplicaGeneration(viewDir)!;
      await f.center.close();
      await f.closeHost(f.host);
      mkdirSync(rootDir);
      writeFleetEdgeConfig(userRoot, "lease-repo", {
        repoId: "lease-repo",
        host: "127.0.0.1",
        port: f.center.port,
        caPath: path.join(f.root, "tls.crt"),
        nodeId: "node-one",
        credential: "secret-node-one",
        viewRoot,
        quotaBytes: 64 * 1024 * 1024,
      });
      const client = openRepoReadClient(
        {
          repoId: "lease-repo" as never,
          rootDir: rootDir as never,
          userRoot,
          ownerId: "cut-test",
          mode: "remote-edge",
        },
        (_url, options) =>
          new Worker(new URL("./fixtures/replica-read-pin-worker.ts", import.meta.url), {
            ...options,
            workerData: { ...options.workerData, barrier: barrier.buffer },
          }),
      );
      Atomics.store(barrier, 0, 1);
      const pending = client.request<{
        rows: { taskId: string }[];
        cut: { revision: number; headDigest: string };
        watermark: number;
      }>("read", ["repo.tasks.list", {}], {
        actor: { principal: { personId: "person-one" }, executor: null },
        source: "local",
      });
      const settled = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      try {
        while (Atomics.load(barrier, 1) === 0) await Atomics.waitAsync(barrier, 1, 0).value;
        const host = await f.openHost(),
          center = await f.openCenter(host);
        assert.equal(
          (await f.commandOn(center, "center-node", { kind: "task-create", taskId: "cut-after", title: "After" }))
            .outcome,
          "applied",
        );
        await catchUpReplica({ ...f.peer("node-one"), port: center.port, viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
        const after = readReplicaGeneration(viewDir)!;
        assert.equal(after.id, before.id, "the receiver must advance in place, without installing another generation");
        assert.ok(after.metadata.position.revision > before.metadata.position.revision);
        Atomics.store(barrier, 2, 1);
        Atomics.notify(barrier, 2);
        const result = await pending,
          revision = result.rows.some((row) => row.taskId === "cut-after")
            ? after.metadata.position.revision
            : before.metadata.position.revision;
        assert.ok(result.rows.some((row) => row.taskId === "cut-before"));
        assert.equal(result.cut.revision, revision, "frame revision must describe the returned rows");
        assert.equal(result.watermark, revision);
        const ledger = openSqliteEventStore({
          databasePath: after.ledgerPath,
          repoId: "lease-repo",
          generation: after.metadata.ledgerGeneration,
          readOnly: true,
        });
        try {
          const head = ledger.eventIdentityAtRevision(revision);
          assert.equal(
            result.cut.headDigest,
            `sha256:${sha256Text(head === null ? "null\n" : serializeEventHead(head))}`,
          );
        } finally {
          ledger.close();
        }
        t.diagnostic(
          JSON.stringify({
            before: before.metadata.position.revision,
            after: after.metadata.position.revision,
            returned: result.cut.revision,
            rows: result.rows.map((row) => row.taskId),
          }),
        );
      } finally {
        Atomics.store(barrier, 2, 1);
        Atomics.notify(barrier, 2);
        await settled;
        await client.close();
      }
    },
  );
}
