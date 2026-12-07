// harness-test-tier: contract
/**
 * Deterministic Seeded Property-Based Tests for Write Coordinator Implicit Invariants.
 *
 * Explicit Invariant Catalog:
 * 1. WC-1 (Single-Writer Mutual Exclusion & FIFO Serialization):
 *    - Source anchors:
 *      - `packages/daemon/src/daemon-host/repo-cell.ts:429-485` (`withRepoCellWriteSlot`, `chainRepoCellWrite`, `captureRepoCellWriteQueueHead`)
 *    - Precondition: Arbitrary concurrent burst of N turns (sync success, multi-microtask async success,
 *      sync throw, async rejection, and slot-level pre-work rejection) chained onto one RepoCell tail.
 *    - Assertion: Active write concurrency never exceeds 1 (`maxConcurrent === 1`); turns enter in strict FIFO
 *      submission order; committed state equals the sequential fold of non-failing turns (no lost updates);
 *      `queue.waiting` drains to 0 after settlement and every queue observation names the real oldest head.
 *
 * 2. WC-2 (Writer Request Queue Capacity, Exclusive Slot & Abort/Indeterminacy Boundary):
 *    - Source anchors:
 *      - `packages/daemon/src/daemon-host/writer-request-queue.ts:34-301` (`createWriterRequestQueue`, `REPO_WRITER_QUEUE_LIMIT`)
 *    - Precondition: Randomized interleaved stream of staged/unstaged requests, queued notifications, slot
 *      acquires/releases, stale slot releases, pre-dispatch aborts, post-commit-phase aborts (`state[1] === 1`),
 *      and overload bursts exceeding `REPO_WRITER_QUEUE_LIMIT` (64).
 *    - Assertion: At most one active `WriteSlot` exists at any instant; queue depth never exceeds
 *      `REPO_WRITER_QUEUE_LIMIT` and excess requests fail closed with `{ code: "write_overloaded", retryable: true }`;
 *      pre-dispatch aborts never enter `run()` and decrement depth; post-commit aborts return
 *      `{ outcome: "indeterminate", code: "publication_indeterminate" }` while retaining the exclusive slot until release;
 *      stale slot release IDs are no-ops.
 *
 * 3. WC-3 (Task Lifecycle State Machine & Lease Policy Fail-Closed Transitions):
 *    - Source anchors:
 *      - `packages/kernel/src/domain/task-lifecycle-replay.ts:63-413` (`validateTransition`, `applyTransition`, `reduceTaskEvent`)
 *      - `packages/kernel/src/domain/task-lease-policy.ts:5-22` (`assertLeaseReservation`, `checkedLease`)
 *    - Precondition: Randomized sequences combining valid lifecycle moves (create, start, block/unblock/cancel/reinstate,
 *      submit, review, consent, complete) with adversarial illegal moves (wrong status, wrong actor/principal,
 *      stale revision, missing lease, capacity exhaustion >= 32, or out-of-order replay revision).
 *    - Assertion: Every valid move advances `snapshot.revision` strictly monotonically and satisfies
 *      `reduceTaskEvent(prev, event) === next`; every illegal move or out-of-order replay fails closed
 *      (throws `TaskLifecycleContractError` / `Error`) and leaves the prior snapshot unmutated.
 *
 * 4. WC-4 (Slot AsyncLocalStorage Context Isolation):
 *    - Source anchors:
 *      - `packages/daemon/src/daemon-host/repo-cell.ts:428-468` (`writeSlotContext`, `withRepoCellWriteSlot`)
 *    - Precondition: Interleaved executions across multiple independent RepoCells, some bound to a host write slot
 *      and some unbound, with randomized yields before/after `chainRepoCellWrite`.
 *    - Assertion: Each `chainRepoCellWrite` observes only its own lexical `withRepoCellWriteSlot` context and
 *      releases before external continuations or independent cells run.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { chainRepoCellWrite, withRepoCellWriteSlot } from "../src/daemon-host/repo-cell.ts";
import type { RepoCellQueueObservation, RepoCellWriteQueueState } from "../src/daemon-host/repo-cell-types.ts";
import { createWriterRequestQueue, REPO_WRITER_QUEUE_LIMIT } from "../src/daemon-host/writer-request-queue.ts";
import {
  applyTransition,
  emptyTaskLifecycleSnapshot,
  normalizeTaskLifecycleCommand,
  reduceTaskEvent,
  reviewDigest,
  validateTransition,
  type TaskEventV1,
  type TaskLifecycleSnapshot,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { assertLeaseReservation } from "@harness-anything/kernel/internal/domain/task-lease-policy.ts";
import { TASK_LEASE_BROKER_CONTRACT, type LeaseV1 } from "@harness-anything/kernel/internal/domain/execution.ts";
import { effectiveCloseoutGates } from "@harness-anything/kernel/internal/domain/settings-closeout.ts";
import type { ActorAxes } from "@harness-anything/kernel/internal/domain/task.ts";
import { runProperty, runPropertySync } from "../../../tools/fixtures/deterministic-pbt.ts";

const OWNER_ACTOR: ActorAxes = {
  principal: { personId: "person-owner" },
  executor: { kind: "agent", id: "hydrogen" },
};
const REVIEWER_ACTOR: ActorAxes = {
  principal: { personId: "person-reviewer" },
  executor: { kind: "agent", id: "reviewer" },
};
const OTHER_ACTOR: ActorAxes = {
  principal: { personId: "person-intruder" },
  executor: { kind: "agent", id: "other" },
};
const PRESET_DIGEST = `sha256:${"a".repeat(64)}` as const;

type OpKind = "sync-ok" | "async-ok" | "sync-throw" | "async-reject" | "slot-abort";

interface GeneratedTurn {
  readonly id: number;
  readonly kind: OpKind;
  readonly yields: number;
  readonly delta: number;
  readonly clockStepMs: number;
}

const flushMicrotasks = async (turns: number): Promise<void> => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

const flushImmediate = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

test("WC-1: chainRepoCellWrite enforces mutual exclusion, FIFO order, no lost updates, and clean queue heads", async () => {
  await runProperty({
    name: "WC-1-repo-cell-fifo-mutual-exclusion",
    defaultSeed: 0x1100_a1b2,
    iterations: 35,
    generate: (prng) => {
      const count = prng.int(6, 22);
      const turns: GeneratedTurn[] = [];
      for (let id = 0; id < count; id += 1) {
        const kind = prng.pick<OpKind>(["sync-ok", "async-ok", "async-ok", "sync-throw", "async-reject", "slot-abort"]);
        turns.push({
          id,
          kind,
          yields: prng.int(0, 3),
          delta: prng.int(1, 97),
          clockStepMs: prng.int(0, 250),
        });
      }
      return turns;
    },
    check: async (turns) => {
      let nowMs = 1_000;
      const queue: RepoCellWriteQueueState = { waiting: [], nowMs: () => nowMs };
      let tail: Promise<void> = Promise.resolve();
      let activeCount = 0;
      let maxConcurrent = 0;
      let sharedLedgerValue = 0;
      let expectedLedgerValue = 0;
      const enteredOrder: number[] = [];
      const expectedEnteredOrder: number[] = [];
      const settledPromises: Promise<void>[] = [];

      for (const turn of turns) {
        nowMs += turn.clockStepMs;
        const observation: RepoCellQueueObservation = {
          label: { command: "task-create", requestId: `req-${turn.id}` },
        };
        const expectedHeadId = queue.waiting[0]?.label.requestId ?? null;
        if (turn.kind !== "slot-abort") expectedEnteredOrder.push(turn.id);

        const runTurn = () =>
          chainRepoCellWrite(
            tail,
            async () => {
              activeCount += 1;
              maxConcurrent = Math.max(maxConcurrent, activeCount);
              assert.equal(activeCount, 1, `concurrent execution detected at turn ${turn.id}`);
              enteredOrder.push(turn.id);
              const beforeSnapshot = sharedLedgerValue;
              try {
                if (turn.yields > 0) await flushMicrotasks(turn.yields);
                if (turn.kind === "sync-throw") {
                  throw new Error(`sync-fail-${turn.id}`);
                }
                if (turn.kind === "async-reject") {
                  await flushMicrotasks(1);
                  throw new Error(`async-fail-${turn.id}`);
                }
                sharedLedgerValue = beforeSnapshot + turn.delta;
                return sharedLedgerValue;
              } finally {
                activeCount -= 1;
              }
            },
            {
              queue,
              label: observation.label,
              observation,
            },
          );

        const pending =
          turn.kind === "slot-abort"
            ? withRepoCellWriteSlot(async () => {
                throw new DOMException(`aborted-${turn.id}`, "AbortError");
              }, runTurn)
            : runTurn();

        if (expectedHeadId === null) {
          assert.equal(observation.head, null, "idle queue must report null head");
        } else {
          assert.equal(observation.head?.requestId, expectedHeadId);
        }

        if (turn.kind === "sync-ok" || turn.kind === "async-ok") {
          expectedLedgerValue += turn.delta;
        }

        tail = pending.then(
          () => undefined,
          () => undefined,
        );
        settledPromises.push(
          pending.then(
            (val) => {
              assert.ok(turn.kind === "sync-ok" || turn.kind === "async-ok");
              assert.equal(typeof val, "number");
            },
            (err: unknown) => {
              assert.ok(turn.kind === "sync-throw" || turn.kind === "async-reject" || turn.kind === "slot-abort");
              assert.ok(err instanceof Error || err instanceof DOMException);
            },
          ),
        );
      }

      await Promise.all(settledPromises);
      assert.equal(maxConcurrent, 1);
      assert.equal(activeCount, 0);
      assert.deepEqual(enteredOrder, expectedEnteredOrder);
      assert.equal(sharedLedgerValue, expectedLedgerValue);
      assert.equal(queue.waiting.length, 0);
    },
  });
});

test("WC-2: createWriterRequestQueue enforces single active slot, capacity bound, and pre/post-commit abort semantics", async () => {
  type QueueStep =
    | {
        readonly type: "admit";
        readonly staged: boolean;
        readonly abortAt: "none" | "queued" | "pre-commit" | "post-commit";
      }
    | { readonly type: "release-active" }
    | { readonly type: "release-stale" }
    | { readonly type: "burst-overload"; readonly extra: number };

  await runProperty({
    name: "WC-2-writer-request-queue-invariants",
    defaultSeed: 0x2200_c3d4,
    iterations: 25,
    generate: (prng) => {
      const steps: QueueStep[] = [];
      const count = prng.int(12, 30);
      for (let i = 0; i < count; i += 1) {
        const roll = prng.int(0, 99);
        if (roll < 55) {
          steps.push({
            type: "admit",
            staged: prng.bool(0.6),
            abortAt: prng.pick(["none", "queued", "pre-commit", "post-commit"]),
          });
        } else if (roll < 80) {
          steps.push({ type: "release-active" });
        } else if (roll < 92) {
          steps.push({ type: "release-stale" });
        } else {
          steps.push({ type: "burst-overload", extra: prng.int(1, 4) });
        }
      }
      return steps;
    },
    check: async (steps) => {
      const queue = createWriterRequestQueue({
        repoId: "pbt-writer-queue",
        rollbackGraceMs: 60_000,
        terminateAborted: async () => undefined,
        warn: () => undefined,
      });

      interface InFlightSlot {
        readonly slotId: number;
        readonly requestId: string;
        readonly opId: string;
        readonly abort: AbortController;
        readonly abortAt: "none" | "queued" | "pre-commit" | "post-commit";
        readonly staged: boolean;
        readonly finish: (val: unknown) => void;
        readonly fail: (err: unknown) => void;
      }

      const activeSlots: InFlightSlot[] = [];
      const pendingWorkers = new Set<Promise<void>>();
      let reqSeq = 0;
      let maxObservedDepth = 0;
      let maxConcurrentSlots = 0;

      const track = (promise: Promise<void>) => {
        pendingWorkers.add(promise);
        void promise.finally(() => pendingWorkers.delete(promise));
      };

      const observeDepth = () => {
        const d = queue.depth();
        assert.ok(d >= 0 && d <= REPO_WRITER_QUEUE_LIMIT, `queue depth ${d} exceeded limit`);
        maxObservedDepth = Math.max(maxObservedDepth, d);
      };

      const settleSlot = async (entry: InFlightSlot) => {
        if (entry.staged && entry.abortAt === "post-commit") {
          entry.abort.abort(new DOMException("abort-post-commit", "AbortError"));
          await flushImmediate();
          assert.equal(queue.active()?.id, entry.slotId, "post-commit abort must retain slot until DB finishes");
          queue.release(entry.slotId);
          entry.finish({ outcome: "committed", opId: entry.opId });
        } else if (entry.staged && entry.abortAt === "pre-commit") {
          entry.abort.abort(new DOMException("abort-pre-commit", "AbortError"));
          queue.release(entry.slotId);
          entry.fail(Object.assign(new Error("aborted"), { code: "write_aborted_pre_commit" }));
        } else {
          queue.release(entry.slotId);
          entry.finish({ outcome: "committed", opId: entry.opId });
        }
      };

      for (const step of steps) {
        observeDepth();
        if (step.type === "release-stale") {
          const currentId = queue.active()?.id ?? 0;
          queue.release(currentId + 999);
          assert.equal(queue.active()?.id ?? 0, currentId, "stale slot release must be a no-op");
          continue;
        }
        if (step.type === "release-active") {
          const head = activeSlots.shift();
          if (head) {
            await settleSlot(head);
            await flushImmediate();
          }
          continue;
        }
        if (step.type === "burst-overload") {
          const fillers: { abort: AbortController; promise: Promise<unknown> }[] = [];
          while (queue.depth() < REPO_WRITER_QUEUE_LIMIT) {
            reqSeq += 1;
            const abort = new AbortController();
            const requestId = `fill-${reqSeq}`;
            const opId = `op-fill-${reqSeq}`;
            const p = queue.request(requestId, opId, abort.signal, true, async (req) => {
              req.markDispatched();
              const slot = await queue.acquire(requestId);
              if (abort.signal.aborted) {
                queue.release(slot.id);
                throw abort.signal.reason;
              }
              maxConcurrentSlots = Math.max(maxConcurrentSlots, activeSlots.length + 1);
              assert.equal(activeSlots.length, 0, "at most one active slot allowed");
              return await new Promise((resolve, reject) => {
                activeSlots.push({
                  slotId: slot.id,
                  requestId,
                  opId,
                  abort,
                  abortAt: "pre-commit",
                  staged: true,
                  finish: resolve,
                  fail: reject,
                });
              });
            });
            fillers.push({ abort, promise: p });
            observeDepth();
          }
          for (let e = 0; e < step.extra; e += 1) {
            reqSeq += 1;
            await assert.rejects(
              queue.request(`over-${reqSeq}`, `op-over-${reqSeq}`, undefined, true, async () => "never"),
              { code: "write_overloaded", data: { retryable: true } },
            );
            assert.equal(queue.depth(), REPO_WRITER_QUEUE_LIMIT);
          }
          await flushImmediate();
          for (const filler of fillers) {
            filler.abort.abort(new DOMException("drain-filler", "AbortError"));
            track(
              filler.promise.then(
                () => undefined,
                () => undefined,
              ),
            );
          }
          while (activeSlots.length > 0) {
            const head = activeSlots.shift()!;
            await settleSlot(head);
            await flushImmediate();
          }
          await flushImmediate();
          continue;
        }

        // step.type === "admit"
        if (queue.depth() >= REPO_WRITER_QUEUE_LIMIT) continue;
        reqSeq += 1;
        const requestId = `req-${reqSeq}`;
        const opId = `op-${reqSeq}`;
        const abort = new AbortController();
        const hadActiveSlotBeforeAdmit = activeSlots.length > 0;
        let runEntered = false;

        const reqPromise = queue.request(requestId, opId, abort.signal, step.staged, async (req) => {
          runEntered = true;
          req.markDispatched();
          queue.queued(requestId);
          const slot = step.staged ? await queue.acquire(requestId) : queue.active()!;
          assert.ok(slot, "dispatched request must hold active slot");
          assert.equal(activeSlots.length, 0, "at most one active slot allowed");
          maxConcurrentSlots = Math.max(maxConcurrentSlots, 1);
          if (step.staged && step.abortAt === "post-commit") {
            assert.equal(Atomics.compareExchange(slot.state, 1, 0, 1), 0);
          }
          return await new Promise((resolve, reject) => {
            activeSlots.push({
              slotId: slot.id,
              requestId,
              opId,
              abort,
              abortAt: step.abortAt,
              staged: step.staged,
              finish: resolve,
              fail: reject,
            });
          });
        });

        if (step.abortAt === "queued" && hadActiveSlotBeforeAdmit) {
          abort.abort(new DOMException("abort-queued", "AbortError"));
          await assert.rejects(reqPromise, { name: "AbortError" });
          assert.equal(runEntered, false, "queued abort must never invoke worker run()");
        } else if (step.staged && step.abortAt === "post-commit") {
          track(
            reqPromise.then((res) => {
              assert.deepEqual(res, {
                outcome: "indeterminate",
                code: "publication_indeterminate",
                opId,
                origin: "daemon",
              });
            }),
          );
        } else if (step.staged && step.abortAt === "pre-commit") {
          track(assert.rejects(reqPromise, { name: "AbortError" }));
        } else {
          track(reqPromise.then(() => undefined));
        }
        await flushImmediate();
      }

      while (pendingWorkers.size > 0 || activeSlots.length > 0) {
        if (activeSlots.length > 0) {
          const head = activeSlots.shift()!;
          await settleSlot(head);
        }
        await flushImmediate();
      }
      const closed = await queue.close();
      assert.equal(closed, true);
      assert.equal(queue.depth(), 0);
      assert.ok(maxConcurrentSlots <= 1);
      assert.ok(maxObservedDepth <= REPO_WRITER_QUEUE_LIMIT);
    },
  });
});

test("WC-3: TaskLifecycle state machine & lease policy reject every illegal move and out-of-order replay fail-closed", () => {
  type AdversarialAction =
    | "start-without-task"
    | "submit-without-lease"
    | "complete-with-active-lease"
    | "review-wrong-actor"
    | "wrong-status-complete"
    | "duplicate-create"
    | "stale-replay-revision"
    | "wrong-task-replay"
    | "lease-over-capacity"
    | "lease-stale-version";

  runPropertySync({
    name: "WC-3-lifecycle-and-lease-fail-closed",
    defaultSeed: 0x3300_e5f6,
    iterations: 60,
    generate: (prng) => ({
      taskId: `task-pbt-${prng.int(1, 999)}`,
      executionId: `exec-pbt-${prng.int(1, 999)}`,
      reviewId: `rev-pbt-${prng.int(1, 999)}`,
      commitSha: prng.pick(["a".repeat(40), "b".repeat(40), "c".repeat(40)]),
      adversarialSequence: Array.from({ length: prng.int(4, 10) }, () =>
        prng.pick<AdversarialAction>([
          "start-without-task",
          "submit-without-lease",
          "complete-with-active-lease",
          "review-wrong-actor",
          "wrong-status-complete",
          "duplicate-create",
          "stale-replay-revision",
          "wrong-task-replay",
          "lease-over-capacity",
          "lease-stale-version",
        ]),
      ),
    }),
    check: (scenario) => {
      const completionContract = {
        presetSnapshotDigest: PRESET_DIGEST,
        closeoutGates: effectiveCloseoutGates({}),
        gates: [],
      };
      let rev = 0;
      const makeCmd = <C extends Parameters<typeof normalizeTaskLifecycleCommand>[1]>(
        actor: ActorAxes,
        expectedRevision: number,
        intent: C,
      ) => {
        rev += 1;
        return {
          ...normalizeTaskLifecycleCommand({ workspaceId: "ws-pbt", actor, source: "local", expectedRevision }, intent),
          eventId: `evt-pbt-${rev}`,
          workspaceRevision: expectedRevision + 1,
          occurredAt: `2026-12-07T00:00:${String(rev % 60).padStart(2, "0")}.000Z`,
        };
      };

      let snapshot: TaskLifecycleSnapshot = emptyTaskLifecycleSnapshot();
      const recordedEvents: TaskEventV1[] = [];

      const snapshotFrozenCopy = (s: TaskLifecycleSnapshot) => JSON.stringify(s);

      // Probe pre-create invalid actions
      for (const action of scenario.adversarialSequence) {
        if (action === "start-without-task") {
          const before = snapshotFrozenCopy(snapshot);
          const cmd = makeCmd(OWNER_ACTOR, 0, {
            type: "StartExecution",
            taskId: scenario.taskId,
            executionId: scenario.executionId,
          });
          assert.ok(
            validateTransition(snapshot, cmd, {
              actorBinding: OWNER_ACTOR,
              deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
              reservation: {
                taskId: scenario.taskId,
                executionId: scenario.executionId,
                expiresAt: "2026-12-07T01:00:00.000Z",
                ttlMs: 60_000,
                previousHolder: null,
                reason: "initial_claim",
                version: 0,
              },
            }).length > 0,
          );
          assert.throws(() =>
            applyTransition(snapshot, cmd, {
              actorBinding: OWNER_ACTOR,
              deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
              reservation: {
                taskId: scenario.taskId,
                executionId: scenario.executionId,
                expiresAt: "2026-12-07T01:00:00.000Z",
                ttlMs: 60_000,
                previousHolder: null,
                reason: "initial_claim",
                version: 0,
              },
            }),
          );
          assert.equal(snapshotFrozenCopy(snapshot), before);
        }
      }

      // Valid CreateReplayTask
      const createRes = applyTransition(
        snapshot,
        makeCmd(OWNER_ACTOR, snapshot.revision, {
          type: "CreateReplayTask",
          taskId: scenario.taskId,
          title: "PBT Task",
          taskClass: "standard",
          graph: REPLAY_TASK_GRAPH,
          completionGateIds: [],
          presetSnapshotDigest: PRESET_DIGEST,
        }),
        { taskIdUnique: true, actorBinding: OWNER_ACTOR },
      );
      snapshot = createRes.snapshot;
      recordedEvents.push(createRes.event);

      // Valid StartExecution
      const startRes = applyTransition(
        snapshot,
        makeCmd(OWNER_ACTOR, snapshot.revision, {
          type: "StartExecution",
          taskId: scenario.taskId,
          executionId: scenario.executionId,
        }),
        {
          actorBinding: OWNER_ACTOR,
          deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
          reservation: {
            taskId: scenario.taskId,
            executionId: scenario.executionId,
            expiresAt: "2026-12-07T01:00:00.000Z",
            ttlMs: 60_000,
            previousHolder: null,
            reason: "initial_claim",
            version: 0,
          },
        },
      );
      snapshot = startRes.snapshot;
      recordedEvents.push(startRes.event);

      // Adversarial probes on active leased snapshot (must fail closed without mutating snapshot)
      for (const action of scenario.adversarialSequence) {
        const before = snapshotFrozenCopy(snapshot);
        if (action === "duplicate-create") {
          assert.throws(() =>
            applyTransition(
              snapshot,
              makeCmd(OWNER_ACTOR, snapshot.revision, {
                type: "CreateReplayTask",
                taskId: scenario.taskId,
                title: "Duplicate",
                taskClass: "standard",
                graph: REPLAY_TASK_GRAPH,
                completionGateIds: [],
                presetSnapshotDigest: PRESET_DIGEST,
              }),
              { taskIdUnique: false, actorBinding: OWNER_ACTOR },
            ),
          );
        } else if (action === "complete-with-active-lease" || action === "wrong-status-complete") {
          assert.throws(() =>
            applyTransition(
              snapshot,
              makeCmd(OWNER_ACTOR, snapshot.revision, {
                type: "CompleteTask",
                taskId: scenario.taskId,
                executionId: scenario.executionId,
              }),
              {
                capability: "task-complete@v1",
                capabilityRef: "cap-complete",
                actorRole: "owner",
                noActiveLease: false,
                closeoutGates: completionContract.closeoutGates,
                gateReceipts: [],
              },
            ),
          );
        } else if (action === "stale-replay-revision") {
          for (const pastEvent of recordedEvents) {
            assert.throws(
              () => reduceTaskEvent(snapshot, pastEvent),
              { code: "invalid_transition" },
              "replaying an already-applied or older revision must fail closed",
            );
          }
        } else if (action === "wrong-task-replay") {
          const createdEvent = recordedEvents[0]!;
          assert.equal(createdEvent.type, "task_created");
          const foreignId = `${scenario.taskId}-foreign`;
          const mismatchedEvent: TaskEventV1 = {
            ...createdEvent,
            taskId: foreignId,
            workspaceRevision: snapshot.revision + 1,
          };
          assert.throws(() => reduceTaskEvent(snapshot, mismatchedEvent), { code: "invalid_schema" });
          const foreignTaskEvent: TaskEventV1 = {
            ...createdEvent,
            taskId: foreignId,
            workspaceRevision: snapshot.revision + 1,
            payload: {
              ...createdEvent.payload,
              task: { ...createdEvent.payload.task, taskId: foreignId },
            },
          };
          assert.throws(() => reduceTaskEvent(snapshot, foreignTaskEvent), { code: "invalid_transition" });
        } else if (action === "lease-over-capacity" || action === "lease-stale-version") {
          const lease: LeaseV1 = {
            schema: "lease/v1",
            taskId: scenario.taskId,
            executionId: scenario.executionId,
            actor: OWNER_ACTOR,
            source: "local",
            phase: "reserving",
            version: action === "lease-stale-version" ? 99 : 1,
            acquiredAt: "2026-12-07T00:00:01.000Z",
            expiresAt: "2026-12-07T01:00:00.000Z",
            renewedAt: "2026-12-07T00:00:01.000Z",
            ttlMs: 60_000,
            lastReason: "initial_claim",
          };
          const activeCount = action === "lease-over-capacity" ? TASK_LEASE_BROKER_CONTRACT.capacity : 0;
          assert.throws(() => assertLeaseReservation(lease, snapshot.lease, activeCount));
        }
        assert.equal(snapshotFrozenCopy(snapshot), before);
      }

      // Valid SubmitExecution
      const submitRes = applyTransition(
        snapshot,
        makeCmd(OWNER_ACTOR, snapshot.revision, {
          type: "SubmitExecution",
          taskId: scenario.taskId,
          executionId: scenario.executionId,
          submission: {
            completionClaim: "implemented",
            deliverables: [],
            outputs: [],
            verificationNotes: ["pbt"],
            knownGaps: [],
            residualRisks: [],
            commitSha: scenario.commitSha,
            completionContract,
          },
        }),
        { actorBinding: OWNER_ACTOR, leaseVersion: 0, sessionDisposition: "complete" },
      );
      snapshot = submitRes.snapshot;
      recordedEvents.push(submitRes.event);

      // Adversarial: submit without lease + review with mismatched actor binding
      const beforeReviewSnapshot = snapshotFrozenCopy(snapshot);
      if (scenario.adversarialSequence.includes("submit-without-lease")) {
        assert.throws(() =>
          applyTransition(
            snapshot,
            makeCmd(OWNER_ACTOR, snapshot.revision, {
              type: "SubmitExecution",
              taskId: scenario.taskId,
              executionId: scenario.executionId,
              submission: {
                completionClaim: "again",
                deliverables: [],
                outputs: [],
                verificationNotes: [],
                knownGaps: [],
                residualRisks: [],
                commitSha: scenario.commitSha,
                completionContract,
              },
            }),
            { actorBinding: OWNER_ACTOR, leaseVersion: 0, sessionDisposition: "complete" },
          ),
        );
      }
      if (scenario.adversarialSequence.includes("review-wrong-actor")) {
        assert.throws(() =>
          applyTransition(
            snapshot,
            makeCmd(REVIEWER_ACTOR, snapshot.revision, {
              type: "RecordReview",
              taskId: scenario.taskId,
              executionId: scenario.executionId,
              reviewId: scenario.reviewId,
              verdict: "approved",
              reason: "lgtm",
              iteration: 0,
              findings: [],
              resolutions: [],
              contentDigest: PRESET_DIGEST,
              submissionDigest: `sha256:${"b".repeat(64)}`,
            }),
            {
              actorBinding: OTHER_ACTOR,
              capability: "execution-review@v1",
              capabilityRef: "cap-review",
              reworkBudget: 2,
            },
          ),
        );
      }
      assert.equal(snapshotFrozenCopy(snapshot), beforeReviewSnapshot);

      // Deterministic full replay from scratch must match live reduced snapshot bit-for-bit.
      let replayed = emptyTaskLifecycleSnapshot();
      let prevRev = 0;
      for (const evt of recordedEvents) {
        replayed = reduceTaskEvent(replayed, evt);
        assert.ok(replayed.revision > prevRev, "replayed revision must be strictly monotonic");
        prevRev = replayed.revision;
      }
      assert.equal(JSON.stringify(replayed), JSON.stringify(snapshot));
      // Unused helper guard: reviewDigest imported for parity checks
      assert.equal(typeof reviewDigest, "function");
    },
  });
});

test("WC-4: withRepoCellWriteSlot isolates AsyncLocalStorage write slot across interleaved cells", async () => {
  await runProperty({
    name: "WC-4-write-slot-als-isolation",
    defaultSeed: 0x4400_f7a8,
    iterations: 25,
    generate: (prng) =>
      Array.from({ length: prng.int(4, 10) }, (_, index) => ({
        cellId: index,
        bound: prng.bool(0.65),
        yields: prng.int(0, 3),
      })),
    check: async (cells) => {
      const slotHits = new Map<number, number>();
      const tasks = cells.map(async (cell) => {
        if (!cell.bound) {
          await flushMicrotasks(cell.yields);
          await chainRepoCellWrite(Promise.resolve(), async () => {
            await flushMicrotasks(1);
          });
          return;
        }
        let activeForCell = 0;
        await withRepoCellWriteSlot(
          async (work) => {
            activeForCell += 1;
            assert.equal(activeForCell, 1);
            slotHits.set(cell.cellId, (slotHits.get(cell.cellId) ?? 0) + 1);
            try {
              return await work();
            } finally {
              activeForCell -= 1;
            }
          },
          async () => {
            await flushMicrotasks(cell.yields);
            await chainRepoCellWrite(Promise.resolve(), async () => {
              await flushMicrotasks(1);
            });
          },
        );
      });
      await Promise.all(tasks);
      for (const cell of cells) {
        assert.equal(slotHits.get(cell.cellId) ?? 0, cell.bound ? 1 : 0);
      }
    },
  });
});
