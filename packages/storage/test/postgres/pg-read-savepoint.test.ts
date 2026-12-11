// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { pgReadSessionPool } from "../../src/pg/pg-read-savepoint.ts";
import { withPgProjectionReadSession } from "../../src/pg/pg-projection-read-session.ts";

function makeStrictLifoSavepointClient(onQuery?: (sql: string) => Promise<void> | void) {
  const savepointStack: string[] = [];
  const log: string[] = [];
  let maxConcurrentActiveSavepoints = 0;

  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      const normalized = sql.trim();
      log.push(normalized);
      const saveMatch = /^SAVEPOINT\s+(\S+)$/iu.exec(normalized);
      if (saveMatch) {
        savepointStack.push(saveMatch[1]!);
        maxConcurrentActiveSavepoints = Math.max(maxConcurrentActiveSavepoints, savepointStack.length);
      } else {
        const rollbackMatch = /^ROLLBACK TO SAVEPOINT\s+(\S+)$/iu.exec(normalized);
        if (rollbackMatch) {
          assert.equal(
            savepointStack.at(-1),
            rollbackMatch[1],
            `interleaved savepoint rollback: expected top ${String(savepointStack.at(-1))}, got ${rollbackMatch[1]}`,
          );
        } else {
          const releaseMatch = /^RELEASE SAVEPOINT\s+(\S+)$/iu.exec(normalized);
          if (releaseMatch) {
            const top = savepointStack.pop();
            assert.equal(
              top,
              releaseMatch[1],
              `interleaved savepoint release: expected top ${String(top)}, got ${releaseMatch[1]}`,
            );
          }
        }
      }
      await onQuery?.(normalized);
      return { rows: [], rowCount: 0 };
    },
    release() {},
  });

  return {
    client: client as unknown as PoolClient,
    log,
    savepointStack,
    getMaxConcurrentActiveSavepoints: () => maxConcurrentActiveSavepoints,
  };
}

test("pgReadSessionPool serializes concurrent Promise.all savepoints in strict FIFO order without LIFO corruption", async () => {
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const completionOrder: string[] = [];

  const harness = makeStrictLifoSavepointClient(async (sql) => {
    if (sql === "SELECT 1") {
      firstEntered.resolve();
      await releaseFirst.promise;
    }
  });
  const basePool = { connect: async () => harness.client } as unknown as Pool;

  await withPostgresTransaction(basePool, async (owner) => {
    const sessionPool = pgReadSessionPool(() => owner);

    const first = withPostgresTransaction(sessionPool, async (c) => {
      await c.query("SELECT 1");
      completionOrder.push("first");
      return "one";
    });
    await firstEntered.promise;

    const second = withPostgresTransaction(sessionPool, async (c) => {
      await c.query("SELECT 2");
      completionOrder.push("second");
      return "two";
    });
    const third = withPostgresTransaction(sessionPool, async (c) => {
      await c.query("SELECT 3");
      completionOrder.push("third");
      return "three";
    });

    // Give second and third a tick to queue on the FIFO mutex while first still holds SAVEPOINT.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(completionOrder, [], "queued readers must wait until active savepoint finishes");
    releaseFirst.resolve();

    const results = await Promise.all([first, second, third]);
    assert.deepEqual(results, ["one", "two", "three"]);
  });

  assert.deepEqual(completionOrder, ["first", "second", "third"]);
  assert.equal(harness.getMaxConcurrentActiveSavepoints(), 1, "at most one savepoint may be active on a shared client");
  assert.deepEqual(harness.savepointStack, [], "all savepoints must be cleanly released");
});

test("pgReadSessionPool unlocks cleanly when an active query throws or a queued caller aborts", async () => {
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const harness = makeStrictLifoSavepointClient(async (sql) => {
    if (sql === "SELECT 'fail'") {
      firstEntered.resolve();
      await releaseFirst.promise;
      throw new Error("boom");
    }
  });
  const basePool = { connect: async () => harness.client } as unknown as Pool;
  const controller = new AbortController();

  await withPostgresTransaction(basePool, async (owner) => {
    const sessionPool = pgReadSessionPool(() => {
      controller.signal.throwIfAborted();
      return owner;
    });

    const failing = withPostgresTransaction(sessionPool, async (c) => {
      await c.query("SELECT 'fail'");
    });
    await firstEntered.promise;

    // Queue a second query while the first is active, then let the first fail.
    const next = withPostgresTransaction(sessionPool, async (c) => {
      await c.query("SELECT 'after-fail'");
      return "recovered";
    });
    releaseFirst.resolve();

    await assert.rejects(failing, /boom/);
    assert.equal(await next, "recovered");

    // Aborting while queued must also reject and leave the mutex unlocked.
    controller.abort(new Error("cancelled"));
    await assert.rejects(
      withPostgresTransaction(sessionPool, async (c) => {
        await c.query("SELECT 'never'");
      }),
      /cancelled/,
    );
  });

  assert.equal(harness.getMaxConcurrentActiveSavepoints(), 1);
  assert.deepEqual(harness.savepointStack, []);
});

test("withPgProjectionReadSession supports concurrent Promise.all projection reads safely on one PoolClient", async () => {
  const harness = makeStrictLifoSavepointClient(async (sql) => {
    if (sql.includes("FROM ha_projection_values")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });
  const pool = { connect: async () => harness.client } as unknown as Pool;
  const controller = new AbortController();

  const [a, b, c] = await withPgProjectionReadSession(
    pool,
    {
      scope: { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: [] },
      repoId: "repo",
      signal: controller.signal,
      deadlineAt: Date.now() + 5_000,
    },
    (projection) =>
      Promise.all([
        projection.getEntity("settings", "repository"),
        projection.getEntity("schedule", "nightly"),
        projection.readTaskChildCounts(["task_1"]),
      ]),
  );

  assert.equal(a, null);
  assert.equal(b, null);
  assert.deepEqual(c, {});
  assert.equal(harness.getMaxConcurrentActiveSavepoints(), 1);
  assert.deepEqual(harness.savepointStack, []);
});
