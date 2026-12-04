// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createPgTaskQueryReader, withStorageWriteRequest } from "../../src/pg/pg-task-query-reader.ts";

const workerUrl = new URL("./pg-query-bridge-wakeup.fixture.ts", import.meta.url);

test("waitForWorker eliminates lost wakeup when writeRequest owner state stays 0", async () => {
  const ownerState = new Int32Array(new SharedArrayBuffer(12));
  Atomics.store(ownerState, 2, 41);

  const reader = createPgTaskQueryReader(
    {
      repoId: "wakeup-test",
      scope: { tenantId: "t", projectId: "p", policyEpoch: 1 },
      queryTimeoutMs: 5_000,
    },
    (input) => {
      input.responsePort.postMessage({ id: 0, result: null });
      Atomics.store(input.ready, 0, 1);
      return Object.assign(new EventEmitter(), {
        unref() {},
        terminate() {
          throw new Error("unexpected termination on fast response");
        },
        postMessage(request: { id: number; op: string }) {
          // Simulate worker posting reply and notifying input.state[0] ONLY, without ever touching ownerState[0].
          input.responsePort.postMessage({ id: request.id, result: { ok: true, id: request.id } });
          Atomics.store(input.state, 0, 1);
          Atomics.notify(input.state, 0);
          if (request.op === "close") input.responsePort.close();
        },
      });
    },
  );

  try {
    await withStorageWriteRequest({ state: ownerState, id: 41 }, async () => {
      const result = reader.executeCanonical({ operation: "head" }) as unknown as { ok: boolean; id: number };
      assert.deepEqual(result, { ok: true, id: 1 });
    });
    assert.equal(Atomics.load(ownerState, 0), 0, "SQL replies must leave owner slot state[0] intact");
  } finally {
    reader.close();
  }
});

test("COMMIT setting owner.state[1] = 1 does not exempt subsequent queries on the same write slot from deadline", async () => {
  const ownerState = new Int32Array(new SharedArrayBuffer(12));
  Atomics.store(ownerState, 2, 42);
  let terminateCalls = 0;

  const reader = createPgTaskQueryReader(
    {
      repoId: "phase-leak-test",
      scope: { tenantId: "t", projectId: "p", policyEpoch: 1 },
      queryTimeoutMs: 60,
      preCommitTimeoutMs: 2_000,
      rollbackGraceMs: 40,
    },
    (input) => {
      const worker = new Worker(workerUrl, {
        workerData: {
          mode: "commit-then-hung-query",
          repoId: input.repoId,
          path: input.path,
          scope: input.scope,
          ready: input.ready,
          state: input.state,
          ownerState,
          responsePort: input.responsePort,
        },
        transferList: [input.responsePort],
      });
      const origTerminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        terminateCalls += 1;
        return origTerminate();
      };
      return worker;
    },
  );

  try {
    await withStorageWriteRequest({ state: ownerState, id: 42 }, async () => {
      // 1. First RPC executes a COMMIT, setting ownerState[1] = 1 for slot-level SyncRep protection.
      reader.maintainRelationCycleAuditPage();
      assert.equal(Atomics.load(ownerState, 1), 1, "slot records post-commit phase");

      // 2. Subsequent query in the same write slot must still obey queryTimeoutMs (must NOT leak phase === 1).
      assert.throws(() => reader.withSession((queries) => queries.list({})), { code: "pg_query_worker_timeout" });
      assert.equal(terminateCalls, 1);
    });
  } finally {
    reader.close();
  }
});

test("host pre-commit abort on owner.state[1] = -1 wakes a pending query worker RPC immediately", async () => {
  const ownerState = new Int32Array(new SharedArrayBuffer(12));
  Atomics.store(ownerState, 2, 43);
  let terminateCalls = 0;

  const reader = createPgTaskQueryReader(
    {
      repoId: "host-abort-wakeup-test",
      scope: { tenantId: "t", projectId: "p", policyEpoch: 1 },
      queryTimeoutMs: 10_000,
      preCommitTimeoutMs: 10_000,
      rollbackGraceMs: 40,
    },
    (input) => {
      const worker = new Worker(workerUrl, {
        workerData: {
          mode: "precommit-host-abort",
          repoId: input.repoId,
          path: input.path,
          scope: input.scope,
          ready: input.ready,
          state: input.state,
          ownerState,
          responsePort: input.responsePort,
        },
        transferList: [input.responsePort],
      });
      const origTerminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        terminateCalls += 1;
        return origTerminate();
      };
      return worker;
    },
  );

  try {
    await withStorageWriteRequest({ state: ownerState, id: 43 }, async () => {
      assert.throws(() => reader.maintainRelationCycleAuditPage(), { code: "pg_query_worker_timeout" });
    });
    assert.equal(terminateCalls, 1);
  } finally {
    reader.close();
  }
});
