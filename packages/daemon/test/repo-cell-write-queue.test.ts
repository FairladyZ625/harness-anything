// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { chainRepoCellWrite, withRepoCellWriteSlot } from "../src/daemon-host/repo-cell.ts";
import type {
  RepoCellApiContext,
  RepoCellQueueObservation,
  RepoCellWriteQueueState,
} from "../src/daemon-host/repo-cell-types.ts";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  INITIAL_SETTINGS_V1,
  resolveHarnessLayout,
  runtimeDefinitionSnapshotArtifact,
  submissionDigest,
  type SubmissionV1,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import { createFleetEdgeRuntimeWorkQueue } from "../src/daemon-host/fleet-edge-runtime.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import type { DaemonLifecycleEntry } from "../src/daemon-host/lifecycle-log.ts";
import type { RuntimeOperatorSession } from "../src/daemon-host/runtime-online-binding.ts";
import { definition, initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { fixtureFence, seedSettingsEvent } from "./repo-settings.fixture.ts";
import { initRepo } from "./task-surface.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { requireMaterializedDirectory } from "../src/daemon-host/repo-cell-materialization.ts";
import { createRepoCellApi } from "../src/daemon-host/repo-cell-api.ts";
import { readEffectiveDispatchArchiveRetention } from "../src/daemon-host/repo-cell-settings-state.ts";
import { ProjectionIdentityMismatchError } from "@harness-anything/storage";
import { repoCellStatus, repoCellStatusCuts } from "../src/daemon-host/repo-cell-status.ts";
import {
  riskTierCompletionContract,
  sameFrozenSubmissionCut,
  submissionForRiskTierRetry,
} from "../src/daemon-host/repo-cell-submit.ts";
import {
  parseBranchCollisions,
  parseGitHistory,
} from "@harness-anything/application/internal/queries/file-trace-read.ts";
import { runGitHistoryLog, runGitHistoryLogAsync, runProcessText } from "../src/daemon-host/process-port.ts";
import {
  enrichCausalContextWithLocalWorktrees,
  makeWorkspaceGitHistoryPort,
  prepareWorkspaceGitHistorySnapshot,
} from "../src/daemon-host/repo-cell-trace-view.ts";

{
  test("queue admission is reported before the preceding write releases its turn", async () => {
    const head = Promise.withResolvers<void>(),
      events: string[] = [];
    const pending = withRepoCellWriteSlot(
      async (work) => {
        events.push("acquired");
        return await work();
      },
      async () => await chainRepoCellWrite(head.promise, () => events.push("work")),
      () => events.push("queued"),
    );
    assert.deepEqual(events, ["queued"]);
    head.resolve();
    await pending;
    assert.deepEqual(events, ["queued", "acquired", "work"]);
  });

  test("a second write starts only after the first queued write settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
      }),
      order: string[] = [];
    let tail: Promise<void> = Promise.resolve();
    const first = chainRepoCellWrite(tail, async () => {
      order.push("first-start");
      await gate;
      order.push("first-end");
    });
    tail = first.then(
      () => undefined,
      () => undefined,
    );
    const second = chainRepoCellWrite(tail, () => {
      order.push("second-start");
    });
    for (let turn = 0; turn < 10 && order.length === 0; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ["first-start"]);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-start", "first-end", "second-start"]);
  });

  test("a waiting write names the live head, its request id and how long it had run", async () => {
    let nowMs = 0,
      release!: () => void;
    const queue: RepoCellWriteQueueState = { waiting: [], nowMs: () => nowMs },
      gate = new Promise<void>((resolve) => {
        release = resolve;
      }),
      started: string[] = [];
    let tail: Promise<void> = Promise.resolve();
    const first = chainRepoCellWrite(
      tail,
      async () => {
        started.push("task-create");
        await gate;
      },
      { queue, label: { command: "task-create", requestId: "writer-request-1" } },
    );
    tail = first.then(
      () => undefined,
      () => undefined,
    );
    for (let turn = 0; turn < 10 && started.length === 0; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    nowMs = 1_250;
    const observation: RepoCellQueueObservation = { label: { command: "task-push", requestId: "writer-request-2" } },
      second = chainRepoCellWrite(tail, () => started.push("task-push"), {
        queue,
        label: observation.label,
        observation,
      });
    assert.deepEqual(observation.head, {
      requestId: "writer-request-1",
      command: "task-create",
      executingMs: 1_250,
    });
    release();
    await Promise.all([first, second]);
    assert.equal(queue.waiting.length, 0, "the head clears when the owning turn settles");
  });

  test("an idle queue records no head and the next waiter sees the turn that started meanwhile", async () => {
    let nowMs = 0,
      release!: () => void;
    const queue: RepoCellWriteQueueState = { waiting: [], nowMs: () => nowMs },
      idle: RepoCellQueueObservation = { label: { command: "fact-record", requestId: "writer-request-1" } },
      first = chainRepoCellWrite(Promise.resolve(), () => undefined, {
        queue,
        label: idle.label,
        observation: idle,
      });
    assert.equal(idle.head, null, "an empty queue has no head to blame");
    await first;
    assert.equal(queue.waiting.length, 0);
    let tail: Promise<void> = Promise.resolve();
    const gate = new Promise<void>((resolve) => {
        release = resolve;
      }),
      head = chainRepoCellWrite(tail, () => gate, {
        queue,
        label: { command: "task-review-execution", requestId: "writer-request-2" },
      });
    tail = head.then(
      () => undefined,
      () => undefined,
    );
    for (let turn = 0; turn < 10 && queue.waiting[0]?.startedAtMs === undefined; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    nowMs = 4_000;
    const waiter: RepoCellQueueObservation = { label: { command: "task-create", requestId: "writer-request-3" } },
      waiting = chainRepoCellWrite(tail, () => undefined, { queue, label: waiter.label, observation: waiter });
    assert.deepEqual(waiter.head, {
      requestId: "writer-request-2",
      command: "task-review-execution",
      executingMs: 4_000,
    });
    release();
    await Promise.all([head, waiting]);
  });

  test("a turn appended in the same tick behind a not-yet-started turn still names it", async () => {
    let nowMs = 10,
      release!: () => void;
    const queue: RepoCellWriteQueueState = { waiting: [], nowMs: () => nowMs },
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    let tail: Promise<void> = Promise.resolve();
    const first = chainRepoCellWrite(tail, () => gate, {
      queue,
      label: { command: "task-review-execution", requestId: "writer-request-1" },
    });
    tail = first.then(
      () => undefined,
      () => undefined,
    );
    nowMs = 25;
    const behind: RepoCellQueueObservation = { label: { command: "task-create", requestId: "writer-request-2" } },
      second = chainRepoCellWrite(tail, () => undefined, {
        queue,
        label: behind.label,
        observation: behind,
      });
    // The first turn has not run yet, so the honest executed time is zero; naming it is still required.
    assert.deepEqual(behind.head, {
      requestId: "writer-request-1",
      command: "task-review-execution",
      executingMs: 0,
    });
    release();
    await Promise.all([first, second]);
  });

  test("a synchronous throw removes its turn so the next waiter names the real head", async () => {
    let nowMs = 0,
      release!: () => void;
    const queue: RepoCellWriteQueueState = { waiting: [], nowMs: () => nowMs },
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    let tail: Promise<void> = Promise.resolve();
    const failing = chainRepoCellWrite(
      tail,
      () => {
        throw new Error("prune failed synchronously");
      },
      { queue, label: { command: "replication-prune", requestId: "writer-request-1" } },
    );
    tail = failing.then(
      () => undefined,
      () => undefined,
    );
    const blocking = chainRepoCellWrite(tail, () => gate, {
      queue,
      label: { command: "task-review-execution", requestId: "writer-request-2" },
    });
    tail = blocking.then(
      () => undefined,
      () => undefined,
    );
    await assert.rejects(failing, /prune failed synchronously/u);
    assert.deepEqual(
      queue.waiting.map((entry) => entry.label.command),
      ["task-review-execution"],
      "the thrown turn must not stay at the head",
    );
    for (let turn = 0; turn < 20 && queue.waiting[0]?.startedAtMs === undefined; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    nowMs = 700;
    const behind: RepoCellQueueObservation = { label: { command: "task-create", requestId: "writer-request-3" } },
      waiting = chainRepoCellWrite(tail, () => undefined, { queue, label: behind.label, observation: behind });
    assert.deepEqual(behind.head, {
      requestId: "writer-request-2",
      command: "task-review-execution",
      executingMs: 700,
    });
    release();
    await Promise.all([blocking, waiting]);
    assert.equal(queue.waiting.length, 0);
  });

  test("a rejected host slot dequeues once, removes its head, and never invokes database work", async () => {
    const queue: RepoCellWriteQueueState = { waiting: [], nowMs: () => 0 };
    let dequeued = 0,
      effects = 0;
    const abort = new DOMException("cancelled before write turn", "AbortError");
    await assert.rejects(
      withRepoCellWriteSlot(
        async () => {
          throw abort;
        },
        () =>
          chainRepoCellWrite(
            Promise.resolve(),
            () => {
              effects++;
            },
            {
              queue,
              label: { command: "task-create", requestId: "aborted" },
              onDequeued: () => {
                dequeued++;
              },
            },
          ),
      ),
      { name: "AbortError" },
    );
    assert.equal(effects, 0);
    assert.equal(dequeued, 1);
    assert.deepEqual(queue.waiting, []);
    await chainRepoCellWrite(Promise.resolve(), () => {
      effects++;
    });
    assert.equal(effects, 1, "the next independent turn must still run");
  });

  test("host slot context remains scoped to its RepoCell and releases before external continuation", async () => {
    const order: string[] = [];
    const continuation = Promise.withResolvers<void>();
    const turnDone = Promise.withResolvers<void>();
    const first = withRepoCellWriteSlot(
      async (work) => {
        order.push("acquire");
        try {
          return await work();
        } finally {
          order.push("release");
        }
      },
      async () => {
        await chainRepoCellWrite(Promise.resolve(), () => order.push("write"));
        turnDone.resolve();
        await continuation.promise;
        order.push("continuation");
      },
    );
    await turnDone.promise;
    await chainRepoCellWrite(Promise.resolve(), () => order.push("independent-cell"));
    assert.deepEqual(order, ["acquire", "write", "release", "independent-cell"]);
    continuation.resolve();
    await first;
  });
}

// --- Consolidated from repo-cell-close-recovery-drain.test.ts ---
{
  const operatorActor = { principal: { personId: "operator-drain" }, executor: null } as const;
  const operatorBinding = { actor: operatorActor, source: "local" as const };
  const authorizedOperator = withPolicyGroup(operatorBinding, "admin");

  function fakeOperatorSession(): RuntimeOperatorSession {
    return {
      provider: {
        policyRef: "test-policy@1",
        authority: "test",
        deniedReasonCode: "actor_unauthorized",
        evaluate: async () => ({
          outcome: "allowed" as const,
          policyRef: "test-policy@1",
          evaluatedAtCut: "test-cut",
          reasonCode: "allowed",
        }),
        withFetchPort: function () {
          return this;
        },
      } as never,
      personId: operatorActor.principal.personId,
      accessToken: "test-access-token",
      url: "https://identity.example.invalid",
      realm: "harness",
      clientId: "harness-center",
    };
  }

  async function seedActiveDispatch(
    rootDir: string,
    repoId: string,
    dispatchKey: string,
  ): Promise<{ readonly dispatchId: string; readonly runtimeSessionId: string }> {
    provisionPolicyTestRepository(repoId);
    const identity = runtimeDispatchIdentity(repoId, dispatchKey);
    const artifact = runtimeDefinitionSnapshotArtifact(definition);
    const seedCell = await openRepoWriterCell(
      {
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(rootDir),
        ownerId: `seed-${repoId}`,
        authorizationCenter: policyTestCenter,
        defaultWriterEpochFence: fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs")),
      },
      { close: async () => undefined } as never,
    );
    try {
      const receipt = await seedCell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_dispatch_requested",
          opId: `seed-${dispatchKey}`,
          payload: {
            ...identity,
            instanceId: definition.instanceId,
            installationId: definition.installationId,
            kindId: definition.kindId,
            dispatchKey,
            definitionSnapshotRef: artifact.ref,
            definitionSnapshot: definition,
          },
          resultBody: artifact.body,
          dispatchContext: { role: null, taskId: null, executionId: null, launchGeneration: 1 },
        },
        authorizedOperator,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    } finally {
      await seedCell.close();
    }
    openDispatchStream(rootDir, {
      dispatchId: identity.dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId: identity.runtimeSessionId,
      instanceId: definition.instanceId,
      startedAt: "2026-11-23T15:00:00.000Z",
      dispatchOpId: `seed-${dispatchKey}`,
      kindId: definition.kindId,
      permissionMode: null,
      binding: operatorBinding,
      cwd: rootDir,
      prompt: "drain test",
      model: definition.model,
      reasoningEffort: null,
      fast: false,
    });
    appendRuntimeWorkerRecord(rootDir, identity.dispatchId, { kind: "process_started", pid: process.pid });
    return identity;
  }

  test("RepoCell.close() waits for in-flight runtime adoption recovery before closing projection (no database is not open)", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-repocell-close-drain-"));
    const repoId = "repocell-close-drain";
    const unhandled: unknown[] = [];
    const lifecycleEntries: DaemonLifecycleEntry[] = [];
    const consoleErrors: string[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(
        args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ""}` : String(arg))).join(" "),
      );
    };
    process.on("unhandledRejection", onUnhandled);

    let releaseSession!: () => void;
    let markSessionEntered!: () => void;
    const sessionEntered = new Promise<void>((resolve) => {
      markSessionEntered = resolve;
    });
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });

    try {
      initIngressRepo(rootDir, 0);
      await seedActiveDispatch(rootDir, repoId, "close-drain-key");

      const cell = await openRepoWriterCell(
        {
          repoId: workspaceId(repoId),
          rootDir: canonicalRoot(rootDir),
          ownerId: "close-drain-test",
          defaultWriterEpochFence: fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs")),
          recordLifecycle: (entry) => lifecycleEntries.push(entry),
          identitySession: async () => {
            markSessionEntered();
            await sessionGate;
            return fakeOperatorSession();
          },
        },
        { close: async () => undefined } as never,
      );

      // Wait deterministically until startup setImmediate -> recoveryWork -> runtimeSpawner.adopt()
      // is mid-flight inside onlineBinding/identitySession, and settle initial follower work so
      // an unfixed close() cannot hide behind slow git drain before closing projection.
      await sessionEntered;
      await cell.settlePendingMaterialization?.("before-close");

      let closeResolved = false;
      const closing = cell.close().then(() => {
        closeResolved = true;
      });

      // Give the event loop a couple of turns so a buggy close() that ignores in-flight recovery finishes prematurely.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const closedBeforeRecoveryDrained = closeResolved;

      // Release the latch so the in-flight recovery attempt resumes and finishes.
      releaseSession();
      await closing;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const dbClosedLifecycleErrors = lifecycleEntries.filter(
        (entry) => "error" in entry && typeof entry.error === "string" && /database is not open/u.test(entry.error),
      );
      const dbClosedConsoleErrors = consoleErrors.filter((line) => /database is not open/u.test(line));

      assert.equal(
        closedBeforeRecoveryDrained,
        false,
        "RepoCell.close() must not close projection while startup runtime adoption recovery is still in flight",
      );
      assert.deepEqual(unhandled, [], `unexpected unhandledRejection: ${String(unhandled)}`);
      assert.deepEqual(
        dbClosedLifecycleErrors,
        [],
        `unexpected database is not open in lifecycle: ${JSON.stringify(dbClosedLifecycleErrors)}`,
      );
      assert.deepEqual(
        dbClosedConsoleErrors,
        [],
        `unexpected database is not open in console.error: ${dbClosedConsoleErrors.join("\n")}`,
      );
    } finally {
      releaseSession?.();
      console.error = originalConsoleError;
      process.off("unhandledRejection", onUnhandled);
      removeTempRepository(rootDir);
    }
  });

  test("RepoCell.close() drains without deadlock when in-flight recovery enters recoveryWork.write() during shutdown", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-repocell-close-nodeadlock-"));
    const repoId = "repocell-close-nodeadlock";
    const unhandled: unknown[] = [];
    const consoleErrors: string[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
    };
    process.on("unhandledRejection", onUnhandled);

    let releaseSession!: () => void;
    let markSessionEntered!: () => void;
    const sessionEntered = new Promise<void>((resolve) => {
      markSessionEntered = resolve;
    });
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });

    try {
      initIngressRepo(rootDir, 0);
      await seedActiveDispatch(rootDir, repoId, "close-nodeadlock-key");

      const cell = await openRepoWriterCell(
        {
          repoId: workspaceId(repoId),
          rootDir: canonicalRoot(rootDir),
          ownerId: "close-nodeadlock-test",
          defaultWriterEpochFence: fixtureFence(repoId, rootDir, path.join(rootDir, ".harness/fixture-writer-epochs")),
          identitySession: async () => {
            markSessionEntered();
            await sessionGate;
            return fakeOperatorSession();
          },
        },
        { close: async () => undefined } as never,
      );

      await sessionEntered;
      const closing = cell.close();
      // Immediately release while close() is draining so recoveryWork proceeds to recoveryWork.write() -> schedule().
      releaseSession();
      await closing;
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.deepEqual(unhandled, [], `unexpected unhandledRejection: ${String(unhandled)}`);
      assert.deepEqual(
        consoleErrors.filter((line) => /database is not open/u.test(line)),
        [],
        `unexpected database is not open: ${consoleErrors.join("\n")}`,
      );
    } finally {
      releaseSession?.();
      console.error = originalConsoleError;
      process.off("unhandledRejection", onUnhandled);
      removeTempRepository(rootDir);
    }
  });

  test("rapid openRepoWriterCell -> close() across startup setImmediate never throws database is not open", async () => {
    const unhandled: unknown[] = [];
    const consoleErrors: string[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
    };
    process.on("unhandledRejection", onUnhandled);

    const roots: string[] = [];
    try {
      for (let index = 0; index < 5; index += 1) {
        const rootDir = mkdtempSync(path.join(tmpdir(), `ha-repocell-rapid-${index}-`));
        roots.push(rootDir);
        initRepo(rootDir);
        const cell = await openRepoWriterCell(
          {
            repoId: workspaceId(`repocell-rapid-${index}`),
            rootDir: canonicalRoot(rootDir),
            ownerId: `rapid-${index}`,
          },
          { close: async () => undefined } as never,
        );
        if (index % 2 === 1) await new Promise<void>((resolve) => setImmediate(resolve));
        await cell.close();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, [], `unexpected unhandledRejection: ${String(unhandled)}`);
      assert.deepEqual(
        consoleErrors.filter((line) => /database is not open/u.test(line)),
        [],
        `unexpected database is not open: ${consoleErrors.join("\n")}`,
      );
    } finally {
      console.error = originalConsoleError;
      process.off("unhandledRejection", onUnhandled);
      for (const root of roots) removeTempRepository(root);
    }
  });

  test("fleet-edge workQueue.drain() awaits in-flight work after close() while skipping newly queued callbacks", async () => {
    let releaseInFlight!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    const ran: string[] = [];
    const queue = createFleetEdgeRuntimeWorkQueue((error) => {
      throw error;
    });

    void queue.schedule(async () => {
      ran.push("in-flight");
      markStarted();
      await gate;
      ran.push("in-flight-finished");
    });
    await started;
    void queue.schedule(() => {
      ran.push("post-close-skipped");
    });

    queue.close();
    let drained = false;
    const draining = queue.drain().then(() => {
      drained = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(drained, false, "drain() must wait until in-flight edge work finishes");

    releaseInFlight();
    await draining;
    assert.equal(drained, true);
    assert.deepEqual(ran, ["in-flight", "in-flight-finished"]);
  });

  test("seedSettingsEvent without keepOpen closes synchronously and never leaks background SQLite work into removeTempRepository", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-seed-settings-drain-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      initRepo(rootDir);
      seedSettingsEvent({ rootDir, repoId: "seed-settings-drain" });
      // Advance one immediate tick so any leaked detached gitFollower starts before teardown force-closes SQLite.
      await new Promise<void>((resolve) => setImmediate(resolve));
      removeTempRepository(rootDir);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(unhandled, [], `unexpected unhandledRejection: ${String(unhandled)}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      removeTempRepository(rootDir);
    }
  });
}

// --- Consolidated from repo-cell-materialization.test.ts ---
{
  test("materialization failures identify stale cuts, local conflicts, and missing directories", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-repo-cell-materialization-")),
      packagePath = "tasks/task-materialization-fixture",
      documentPath = `${packagePath}/task_plan.md`;
    t.after(() => removeTempRepository(root));
    initIngressRepo(root, 0);

    const authoredDirectory = path.join(resolveHarnessLayout(root).authoredRoot, packagePath),
      workspaceDirectory = path.relative(root, authoredDirectory).split(path.sep).join("/"),
      workspaceDocumentPath = `${workspaceDirectory}/task_plan.md`;
    const requireWithStatus = (worktree: {
      readonly cut: { readonly revision: number } | null;
      readonly conflicts?: readonly string[];
    }) =>
      requireMaterializedDirectory(
        {
          rootDir: canonicalRoot(root),
          store: { followerStatus: () => ({ worktree }) },
        } as never,
        documentPath,
        7,
      );

    assert.throws(
      () => requireWithStatus({ cut: { revision: 6 } }),
      (error: unknown) =>
        error instanceof Error && error.message.includes("worktree cut revision 6, behind required revision 7"),
    );

    mkdirSync(authoredDirectory, { recursive: true });
    writeFileSync(path.join(authoredDirectory, "task_plan.md"), "# Fixture\n");
    assert.throws(
      () =>
        requireWithStatus({
          cut: { revision: 7 },
          conflicts: [`${workspaceDocumentPath}`],
        }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(`local materialization conflicts at ${workspaceDocumentPath}`) &&
        error.message.includes(`ha doc materialize --path ${workspaceDocumentPath}`),
    );

    unlinkSync(path.join(authoredDirectory, "task_plan.md"));
    rmdirSync(authoredDirectory);
    assert.throws(
      () => requireWithStatus({ cut: { revision: 7 }, conflicts: [] }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.toLowerCase().includes(`authored directory ${workspaceDirectory} is missing`),
    );
  });
}

// --- Consolidated from repo-cell-readiness.test.ts ---
{
  type Cut = { readonly status: "ready" | "pending"; readonly watermark: number; readonly sourceRevision: number };

  function readinessContext(
    cut: Cut,
    counters: { list: number; readCut: number },
    state = "attached",
  ): RepoCellApiContext {
    return {
      extracted: {},
      mode: "local",
      fleetRoster: null,
      input: { repoId: "repository" },
      state,
      causeClass: null,
      latched: () => "latched",
      cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      projection: {
        readCut: () => {
          counters.readCut += 1;
          return cut;
        },
        list: () => {
          counters.list += 1;
          return { ...cut, rows: [], warnings: [] };
        },
      },
    } as unknown as RepoCellApiContext;
  }

  test("verifyReadiness probes the projection cut without materializing task rows", async () => {
    const counters = { list: 0, readCut: 0 },
      cell = createRepoCellApi(readinessContext({ status: "ready", watermark: 7, sourceRevision: 7 }, counters));

    assert.deepEqual(await cell.verifyReadiness(), { cellState: "attached", l2State: "ready" });
    assert.equal(counters.readCut, 1);
    assert.equal(counters.list, 0, "a readiness verdict must not read the task snapshot list");
  });

  test("verifyReadiness fails closed on a pending cut and a latched cell", async () => {
    const pending = { list: 0, readCut: 0 };
    await assert.rejects(
      createRepoCellApi(
        readinessContext({ status: "pending", watermark: 6, sourceRevision: 7 }, pending),
      ).verifyReadiness(),
      (error: Error & { code?: string }) =>
        error.code === "repo_unavailable" && /L2 projection is not ready/u.test(error.message),
    );
    assert.equal(pending.list, 0);

    const latched = { list: 0, readCut: 0 };
    await assert.rejects(
      createRepoCellApi(
        readinessContext({ status: "ready", watermark: 7, sourceRevision: 7 }, latched, "unavailable"),
      ).verifyReadiness(),
      /latched/u,
    );
    assert.equal(latched.readCut, 0);
  });
}

// --- Consolidated from repo-cell-settings-retention.test.ts ---
{
  const projectionOf = (settingsValue: unknown): Pick<TaskProjectionQueries, "getEntity"> => ({
    getEntity: (entityKind: string, entityId: string) =>
      entityKind === "settings" && entityId === "repository" && settingsValue !== undefined
        ? { value: settingsValue }
        : null,
  });

  test("dispatch archive retention falls back to the declared defaults without a settings entity", () => {
    assert.deepEqual(readEffectiveDispatchArchiveRetention(projectionOf(undefined)), {
      retentionDays: INITIAL_SETTINGS_V1.dispatchArchive.retentionDays,
      retentionBytes: INITIAL_SETTINGS_V1.dispatchArchive.retentionBytes,
    });
    assert.equal(INITIAL_SETTINGS_V1.dispatchArchive.retentionDays, 60);
    assert.equal(INITIAL_SETTINGS_V1.dispatchArchive.retentionBytes, 0);
  });

  test("dispatch archive retention reads the repository settings, including limits disabled with 0", () => {
    assert.deepEqual(
      readEffectiveDispatchArchiveRetention(
        projectionOf({ dispatchArchive: { retentionDays: 7, retentionBytes: 53_687_091_200 } }),
      ),
      { retentionDays: 7, retentionBytes: 53_687_091_200 },
    );
    assert.deepEqual(
      readEffectiveDispatchArchiveRetention(projectionOf({ dispatchArchive: { retentionDays: 0, retentionBytes: 0 } })),
      { retentionDays: 0, retentionBytes: 0 },
    );
  });

  test("a settings entity from before the fields existed reads the defaults, not a hole", () => {
    assert.deepEqual(readEffectiveDispatchArchiveRetention(projectionOf({ defaultVertical: "software/coding" })), {
      retentionDays: 60,
      retentionBytes: 0,
    });
  });
}

// --- Consolidated from repo-cell-status.test.ts ---
{
  test("status reports projection identity failure without blocking backup or publishing a completed cut", () => {
    const error = new ProjectionIdentityMismatchError(),
      context: Parameters<typeof repoCellStatus>[0] = {
        input: { repoId: "corrupt-cache" },
        rootDir: "/unused",
        mode: "local",
        state: "attached",
        generation: 3,
        queueDepth: 0,
        lastError: null,
        causeClass: null,
        recovery: { elapsedMs: 0, status: "none" },
        recoveryUncertain: false,
        projection: {
          readCut: () => {
            throw error;
          },
        } as never,
        store: { materializationHealth: () => null, followerStatus: () => ({}) } as never,
      };
    const status = repoCellStatus(context);
    assert.equal(status.state, "attached");
    assert.equal(status.projectionReadable, false);
    assert.equal(status.projectionWatermark, undefined);
    assert.equal(status.ledgerRevision, undefined);
    assert.equal(status.lastError, error.message);
    assert.equal(status.causeClass, "projection");
    assert.equal(repoCellStatusCuts(context), null);
    const unexpected = new Error("unrelated failure");
    assert.throws(
      () =>
        repoCellStatus({
          ...context,
          projection: {
            readCut: () => {
              throw unexpected;
            },
          } as never,
        }),
      (actual) => actual === unexpected,
    );
  });
}

// --- Consolidated from repo-cell-submit-risk-tier.test.ts ---
{
  const digest = `sha256:${"a".repeat(64)}`;

  test("a legacy cut keeps its bytes only when the caller explicitly resumes it", () => {
    const assessment: NonNullable<SubmissionV1["riskTierAssessment"]> = {
        schema: "task-risk-tier-assessment/v1",
        declaredTier: "low",
        effectiveTier: "medium",
        deliveryBaseSha: "b".repeat(40),
        deliveryHeadSha: "c".repeat(40),
        matchedPathReviewers: [],
        reasons: [],
      },
      derived = {
        commitSha: "c".repeat(40),
        deliverables: ["README.md"],
        outputs: [],
        completionClaim: "Verified delivery.",
        verificationNotes: ["README checked."],
        knownGaps: [],
        residualRisks: [],
        completionContract: {
          presetSnapshotDigest: digest,
          gates: [],
          closeoutGates: { review: false, consent: false, factDisposition: false, codeDoc: true },
        },
      } as SubmissionV1,
      frozenWithAssessment = { ...derived, riskTierAssessment: assessment },
      { riskTierAssessment: _assessment, ...legacyFrozen } = frozenWithAssessment,
      frozen = legacyFrozen as SubmissionV1;
    assert.equal(sameFrozenSubmissionCut(derived, frozenWithAssessment), true);
    let rebuiltContract = false;
    const retry = submissionForRiskTierRetry(
      derived,
      frozen,
      assessment,
      () => {
        rebuiltContract = true;
        return derived.completionContract;
      },
      true,
    );
    assert.equal(rebuiltContract, false);
    assert.equal(retry.riskTierAssessment, undefined);
    assert.equal(submissionDigest(retry), submissionDigest(frozen));
    rebuiltContract = false;
    const submission = submissionForRiskTierRetry(derived, frozen, assessment, () => {
      rebuiltContract = true;
      return derived.completionContract;
    });
    assert.equal(rebuiltContract, true);
    assert.equal(submission.riskTierAssessment, assessment);
    assert.notEqual(submissionDigest(submission), submissionDigest(frozen));
    assert.equal(
      sameFrozenSubmissionCut({ ...derived, deliverables: ["different-artifact"] }, frozenWithAssessment),
      false,
      "artifact-only cuts with a null commit SHA still require an exact frozen submission match",
    );
    const changedClaim = { ...derived, completionClaim: "Updated delivery claim." };
    assert.equal(sameFrozenSubmissionCut(changedClaim, frozen), false);
    let rebuiltChangedCutContract = false;
    const changedCut = submissionForRiskTierRetry(changedClaim, frozen, assessment, () => {
      rebuiltChangedCutContract = true;
      return derived.completionContract;
    });
    assert.equal(rebuiltChangedCutContract, true);
    assert.equal(changedCut.riskTierAssessment, assessment);
  });

  test("risk-floor escalation applies the effective high-tier review and consent gates", () => {
    const contract: SubmissionV1["completionContract"] = {
        presetSnapshotDigest: digest,
        gates: [],
        closeoutGates: { review: false, consent: true, factDisposition: false, codeDoc: true },
      },
      assessment: NonNullable<SubmissionV1["riskTierAssessment"]> = {
        schema: "task-risk-tier-assessment/v1",
        declaredTier: "low",
        effectiveTier: "high",
        deliveryBaseSha: "b".repeat(40),
        deliveryHeadSha: "c".repeat(40),
        matchedPathReviewers: [],
        reasons: ["repository risk floor"],
      },
      escalated = riskTierCompletionContract(contract, assessment),
      medium = riskTierCompletionContract(contract, {
        ...assessment,
        declaredTier: "medium",
        effectiveTier: "medium",
      }),
      mediumEscalated = riskTierCompletionContract(contract, {
        ...assessment,
        declaredTier: "medium",
        effectiveTier: "high",
      }),
      low = riskTierCompletionContract(contract, {
        ...assessment,
        declaredTier: "low",
        effectiveTier: "low",
      }),
      high = riskTierCompletionContract(contract, {
        ...assessment,
        declaredTier: "high",
        effectiveTier: "high",
      });

    assert.equal(escalated.closeoutGates.review, true);
    assert.equal(escalated.closeoutGates.consent, true);
    assert.equal(medium.closeoutGates.review, true);
    assert.equal(medium.closeoutGates.consent, true, "medium keeps its repository-resolved consent gate");
    assert.equal(mediumEscalated.closeoutGates.review, true);
    assert.equal(mediumEscalated.closeoutGates.consent, true, "raising review tier leaves medium consent unchanged");
    assert.equal(low.closeoutGates.review, false);
    assert.equal(low.closeoutGates.consent, false);
    assert.equal(high.closeoutGates.review, true);
    assert.equal(high.closeoutGates.consent, true);
  });

  test("a historical GUI assessment field does not add a completion gate", () => {
    const contract: SubmissionV1["completionContract"] = {
        presetSnapshotDigest: digest,
        gates: [],
        closeoutGates: { review: false, consent: false, factDisposition: false, codeDoc: true },
      },
      assessment: NonNullable<SubmissionV1["riskTierAssessment"]> = {
        schema: "task-risk-tier-assessment/v1",
        declaredTier: "low",
        effectiveTier: "low",
        deliveryBaseSha: "b".repeat(40),
        deliveryHeadSha: "c".repeat(40),
        matchedPathReviewers: [],
        reasons: [],
        guiAcceptanceRequired: true,
      };

    assert.deepEqual(riskTierCompletionContract(contract, assessment).gates, []);
  });
}

// --- Consolidated from repo-cell-trace-view.test.ts ---
{
  const TASK_A = "task_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    TASK_C = "task_cccccccccccccccccccccccccc",
    TARGET = "packages/demo/src/target.ts",
    OTHER = "packages/demo/src/other.ts";

  function git(cwd: string, ...args: string[]): string {
    return runProcessText(
      "git",
      ["-c", "user.name=Trace Test", "-c", "user.email=trace@example.invalid", "-c", "commit.gpgsign=false", ...args],
      cwd,
    );
  }

  function write(root: string, file: string, body: string): void {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), body);
  }

  function withDir(run: (dir: string) => void): void {
    const dir = mkdtempSync(path.join(tmpdir(), "ha-trace-git-"));
    try {
      run(dir);
    } finally {
      removeTempRepository(dir);
    }
  }

  test("a cell without a Git worktree reports git_worktree_unavailable instead of an empty history", () => {
    withDir((dir) => {
      const port = makeWorkspaceGitHistoryPort(dir);
      for (const outcome of [
        port.readPathHistory({ paths: [TARGET], maxCommits: 5 }),
        port.readBranchCollisions!({ paths: [TARGET], maxCommits: 5 }),
      ])
        assert.deepEqual(
          {
            availability: outcome.availability,
            reason: outcome.availability === "unavailable" ? outcome.reason : null,
          },
          { availability: "unavailable", reason: "git_worktree_unavailable" },
        );
    });
  });

  test("an unborn HEAD is a valid repository with no history; a broken repository is git_log_failed with diagnostics", () => {
    withDir((dir) => {
      git(dir, "init", "-q", "-b", "main");
      assert.deepEqual(makeWorkspaceGitHistoryPort(dir).readPathHistory({ paths: [TARGET], maxCommits: 5 }), {
        availability: "available",
        stdout: "",
      });
    });
    withDir((dir) => {
      writeFileSync(path.join(dir, ".git"), "gitdir: ./missing-git-dir\n");
      const outcome = makeWorkspaceGitHistoryPort(dir).readPathHistory({ paths: [TARGET], maxCommits: 5 });
      assert.equal(outcome.availability, "unavailable");
      if (outcome.availability !== "unavailable") return;
      assert.equal(outcome.reason, "git_log_failed");
      assert.match(outcome.message, /exit 128/u, "the exit status is preserved");
      const raw = runGitHistoryLog(dir, ["log", "-1"]);
      assert.equal(raw.ok, false);
      if (!raw.ok) {
        assert.equal(raw.exitCode, 128);
        assert.equal(raw.errorCode, null);
        assert.ok(raw.stderr.length > 0 && Buffer.byteLength(raw.stderr) <= 512, "bounded stderr digest");
      }
    });
  });

  test("one batched first-parent history covers several paths; unmerged task branches surface as collisions", () => {
    withDir((dir) => {
      git(dir, "init", "-q", "-b", "main");
      write(dir, TARGET, "export const a = 1;\n");
      write(dir, OTHER, "export const b = 1;\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "chore: seed");
      git(dir, "checkout", "-q", "-b", TASK_A);
      write(dir, TARGET, "export const a = 2;\n");
      git(dir, "commit", "-q", "-am", "feat: change target");
      git(dir, "checkout", "-q", "main");
      git(dir, "merge", "-q", "--no-ff", "-m", `Merge pull request #12 from owner/${TASK_A}`, TASK_A);
      git(dir, "checkout", "-q", "-b", TASK_C);
      write(dir, TARGET, "export const a = 3;\n");
      git(dir, "commit", "-q", "-am", "wip: concurrent edit");
      git(dir, "checkout", "-q", "main");
      const port = makeWorkspaceGitHistoryPort(dir),
        history = port.readPathHistory({ paths: [TARGET, OTHER], maxCommits: 10 });
      assert.equal(history.availability, "available");
      if (history.availability !== "available") return;
      const commits = parseGitHistory(history.stdout);
      assert.deepEqual(
        commits.map((commit) => [commit.prNumber, commit.taskId, commit.files]),
        [
          [12, TASK_A, [TARGET]],
          [null, null, [OTHER, TARGET]],
        ],
        "first-parent: the merge is attributed, the branch-internal commit is not walked",
      );
      const collisions = port.readBranchCollisions!({ paths: [TARGET, OTHER], maxCommits: 10 });
      assert.equal(collisions.availability, "available");
      if (collisions.availability !== "available") return;
      assert.deepEqual(
        [...parseBranchCollisions(collisions.stdout, [TARGET, OTHER])],
        [[TASK_C, { branch: TASK_C, commits: 1, tracePaths: new Set([TARGET]) }]],
      );
      const quiet = port.readBranchCollisions!({ paths: [OTHER], maxCommits: 10 });
      assert.equal(quiet.availability === "available" && parseBranchCollisions(quiet.stdout, [OTHER]).size, 0);
    });
  });

  test("managed worktrees report only requested dirty paths, with or without staging", () => {
    withDir((dir) => {
      git(dir, "init", "-q", "-b", "main");
      write(dir, TARGET, "export const a = 1;\n");
      write(dir, OTHER, "export const b = 1;\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "chore: seed");
      const staged = path.join(dir, ".worktrees", TASK_A),
        unstaged = path.join(dir, ".worktrees", TASK_C),
        added = "packages/demo/src/new file.ts";
      git(dir, "worktree", "add", "-qb", TASK_A, staged);
      git(dir, "worktree", "add", "-qb", TASK_C, unstaged);
      write(staged, OTHER, "export const b = 2;\n");
      git(staged, "add", "--", OTHER);
      write(unstaged, TARGET, "export const a = 3;\n");
      write(unstaged, added, "export const c = 1;\n");
      const port = makeWorkspaceGitHistoryPort(dir);
      const scan = port.readDirtyWorktreeCollisions?.({ paths: [TARGET, OTHER, added] });
      assert.deepEqual(
        scan?.collisions.toSorted((a, b) => a.taskId.localeCompare(b.taskId)),
        [
          { taskId: TASK_A, tracePaths: [OTHER] },
          { taskId: TASK_C, tracePaths: [TARGET, added] },
        ],
      );
      assert.deepEqual(
        { scanned: scan?.scannedWorktrees, notScanned: scan?.notScannedWorktrees },
        { scanned: 2, notScanned: 0 },
      );
      assert.deepEqual(port.readDirtyWorktreeCollisions?.({ paths: [TARGET], excludeTaskId: TASK_C }), {
        collisions: [],
        scannedWorktrees: 1,
        notScannedWorktrees: 0,
        truncated: false,
      });
      assert.deepEqual(port.readDirtyWorktreeCollisions?.({ paths: ["packages/demo/src/*.ts"] })?.collisions, []);
      assert.equal(git(unstaged, "rev-parse", "HEAD"), git(dir, "rev-parse", "HEAD"));
    });
  });

  test("dirty worktree scan prioritizes the most recently active worktree and reports the unscanned remainder", () => {
    withDir((dir) => {
      git(dir, "init", "-q", "-b", "main");
      write(dir, TARGET, "export const a = 1;\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "chore: seed");
      const managedRoot = path.join(dir, ".worktrees");
      mkdirSync(managedRoot);
      let lastWorktree = "";
      for (let index = 0; index < 33; index++) {
        const taskId = `task_${index.toString(16).padStart(26, "0")}`,
          worktree = path.join(managedRoot, taskId);
        git(dir, "worktree", "add", "-q", "--detach", worktree, "HEAD");
        lastWorktree = worktree;
      }
      write(lastWorktree, TARGET, "export const a = 2;\n");
      const recent = new Date(Date.now() + 60_000);
      utimesSync(lastWorktree, recent, recent);

      const scan = makeWorkspaceGitHistoryPort(dir).readDirtyWorktreeCollisions?.({ paths: [TARGET] });
      assert.ok(scan);
      assert.equal(scan.scannedWorktrees, 32);
      assert.equal(scan.notScannedWorktrees, 1);
      assert.equal(scan.truncated, true);
      assert.deepEqual(scan.collisions, [{ taskId: path.basename(lastWorktree), tracePaths: [TARGET] }]);
    });
  });

  test("runGitHistoryLogAsync preserves exit status, error code, and bounded stderr without blocking", async () => {
    const missing = await runGitHistoryLogAsync(path.join(tmpdir(), `ha-missing-${Date.now()}`), ["log", "-1"]);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.exitCode, null);
      assert.equal(missing.errorCode, "ENOENT");
    }
    const dir = mkdtempSync(path.join(tmpdir(), "ha-trace-git-async-"));
    try {
      writeFileSync(path.join(dir, ".git"), "gitdir: ./missing-git-dir\n");
      const broken = await runGitHistoryLogAsync(dir, ["log", "-1"]);
      assert.equal(broken.ok, false);
      if (!broken.ok) {
        assert.equal(broken.exitCode, 128);
        assert.equal(broken.errorCode, null);
        assert.ok(broken.stderr.length > 0 && Buffer.byteLength(broken.stderr) <= 512, "bounded stderr digest");
      }
    } finally {
      removeTempRepository(dir);
    }
  });

  test("the edge dispatch collision scan probes worktrees concurrently off the event loop", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ha-trace-edge-scan-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      write(dir, TARGET, "export const a = 1;\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "chore: seed");
      for (const taskId of [TASK_A, TASK_C]) {
        const worktree = path.join(dir, ".worktrees", taskId);
        git(dir, "worktree", "add", "-q", "--detach", worktree, "HEAD");
        write(worktree, TARGET, `export const a = "${taskId}";\n`);
      }
      let inFlight = 0,
        maxInFlight = 0;
      const context = await enrichCausalContextWithLocalWorktrees(null, {
        workspaceRoot: dir,
        plan: `Change \`${TARGET}\`.`,
        taskId: "task_dddddddddddddddddddddddddd",
        skip: false,
        surfaceOverlaps: {
          overlaps: [
            {
              taskId: TASK_A,
              title: "Submitted bundle overlap",
              status: "submitted",
              confidence: "high",
              paths: [TARGET],
            },
          ],
          truncated: false,
        },
        runGit: async (root, args, timeoutMs) => {
          maxInFlight = Math.max(maxInFlight, ++inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 25));
            return await runGitHistoryLogAsync(root, args, timeoutMs);
          } finally {
            inFlight -= 1;
          }
        },
      });
      assert.equal(maxInFlight, 2, "both worktree probes are in flight together");
      for (const taskId of [TASK_A, TASK_C]) assert.match(context ?? "", new RegExp(taskId, "u"));
      assert.match(
        context ?? "",
        /<overlap ref="task\/task_aaaaaaaaaaaaaaaaaaaaaaaaaa"[^>]*status="submitted" confidence="high">/u,
      );
      assert.equal(
        await enrichCausalContextWithLocalWorktrees("kept", {
          workspaceRoot: dir,
          plan: "",
          taskId: TASK_A,
          skip: true,
        }),
        "kept",
      );
    } finally {
      removeTempRepository(dir);
    }
  });

  test("prepareWorkspaceGitHistorySnapshot collects history and collisions asynchronously and fails closed on path drift", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ha-trace-snapshot-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      write(dir, TARGET, "export const a = 1;\n");
      write(dir, OTHER, "export const b = 1;\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "chore: seed");
      git(dir, "checkout", "-q", "-b", TASK_A);
      write(dir, TARGET, "export const a = 2;\n");
      git(dir, "commit", "-q", "-am", "feat: change target");
      git(dir, "checkout", "-q", "main");
      git(dir, "merge", "-q", "--no-ff", "-m", `Merge pull request #12 from owner/${TASK_A}`, TASK_A);
      git(dir, "checkout", "-q", "-b", TASK_C);
      write(dir, TARGET, "export const a = 3;\n");
      git(dir, "commit", "-q", "-am", "wip: concurrent edit");
      git(dir, "checkout", "-q", "main");
      const dirtyWorktree = path.join(dir, ".worktrees", TASK_C);
      git(dir, "worktree", "add", "-q", "--detach", dirtyWorktree, "HEAD");
      write(dirtyWorktree, TARGET, "export const a = 4;\n");

      let gitInvocations = 0;
      const snapshot = await prepareWorkspaceGitHistorySnapshot({
        rootDir: dir,
        paths: [TARGET, OTHER],
        excludeTaskId: TASK_A,
        runGit: async (root, args, timeoutMs) => {
          gitInvocations += 1;
          return runGitHistoryLogAsync(root, args, timeoutMs);
        },
      });
      const afterPrepare = gitInvocations;
      assert.ok(afterPrepare >= 2, "pre-collection runs git log and worktree status asynchronously");

      const history = snapshot.readPathHistory({ paths: [TARGET, OTHER], maxCommits: 10 });
      assert.equal(history.availability, "available");
      if (history.availability === "available") {
        assert.deepEqual(
          parseGitHistory(history.stdout).map((commit) => [commit.prNumber, commit.taskId]),
          [
            [12, TASK_A],
            [null, null],
          ],
        );
      }
      const branches = snapshot.readBranchCollisions!({ paths: [TARGET, OTHER], maxCommits: 10 });
      assert.equal(branches.availability, "available");
      if (branches.availability === "available") {
        assert.deepEqual(
          [...parseBranchCollisions(branches.stdout, [TARGET, OTHER])],
          [[TASK_C, { branch: TASK_C, commits: 1, tracePaths: new Set([TARGET]) }]],
        );
      }
      assert.deepEqual(snapshot.readDirtyWorktreeCollisions!({ paths: [TARGET, OTHER], excludeTaskId: TASK_A }), {
        collisions: [{ taskId: TASK_C, tracePaths: [TARGET] }],
        scannedWorktrees: 1,
        notScannedWorktrees: 0,
        truncated: false,
      });
      assert.equal(gitInvocations, afterPrepare, "consuming a matching snapshot spawns zero git subprocesses");

      // Path drift between pre-collection and publication returns structured unavailable without calling git.
      const driftedHistory = snapshot.readPathHistory({ paths: [OTHER], maxCommits: 10 });
      assert.equal(driftedHistory.availability, "unavailable");
      if (driftedHistory.availability === "unavailable") {
        assert.equal(driftedHistory.reason, "git_worktree_unavailable");
        assert.match(driftedHistory.message, /snapshot does not match/u);
      }
      const driftedBranches = snapshot.readBranchCollisions!({ paths: [OTHER], maxCommits: 10 });
      assert.equal(driftedBranches.availability, "unavailable");
      assert.deepEqual(snapshot.readDirtyWorktreeCollisions!({ paths: [OTHER], excludeTaskId: TASK_A }), {
        collisions: [],
        scannedWorktrees: 0,
        notScannedWorktrees: 0,
        truncated: false,
      });
      assert.equal(gitInvocations, afterPrepare, "path drift never falls back to spawning git");

      // Empty path snapshots invoke zero git processes and fail closed if paths appear before publication.
      let emptyCalls = 0;
      const emptySnapshot = await prepareWorkspaceGitHistorySnapshot({
        rootDir: dir,
        paths: [],
        runGit: async (root, args, timeoutMs) => {
          emptyCalls += 1;
          return runGitHistoryLogAsync(root, args, timeoutMs);
        },
      });
      assert.equal(emptyCalls, 0);
      assert.equal(emptySnapshot.readPathHistory({ paths: [TARGET], maxCommits: 5 }).availability, "unavailable");
      assert.equal(emptyCalls, 0);
    } finally {
      removeTempRepository(dir);
    }
  });
}
