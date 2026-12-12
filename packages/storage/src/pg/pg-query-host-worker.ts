import { parentPort, workerData } from "node:worker_threads";
import type { Pool, PoolClient } from "pg";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { createPostgresPool } from "../postgres/transaction.ts";
import { ensurePoolDialectCapabilities } from "../postgres/dialect.ts";
import type { PgHostData, PgHostSession } from "./pg-query-host.ts";
import { cancelPgQueries, pgQueryStartup } from "./pg-query-startup.ts";
import { startPgQuerySession } from "./pg-task-query-worker.ts";

const data = workerData as PgHostData,
  port = parentPort!,
  pool = createPostgresPool(data.connectionString, {
    max: 24,
    statement_timeout: data.statementTimeoutMs,
    connectionTimeoutMillis: data.statementTimeoutMs,
  }),
  authority = data.authorityConnectionString ? createPostgresPool(data.authorityConnectionString, { max: 2 }) : null,
  sessions = new Set<ReturnType<typeof startPgQuerySession>>(),
  startup = pgQueryStartup(pool, true, fatal);

let failure: Error | undefined;
function fatal(error: Error, exiting = false) {
  Atomics.store(data.count, 0, 0);
  failure ??= error;
  const failSessions = () => {
    for (const session of sessions) session.fail(failure!, exiting);
  };
  if (exiting) failSessions();
  else void startup.close().finally(failSessions).catch(consumeKnownError);
}

pool.on("error", (error) => fatal(error));
authority?.on("error", (error) => fatal(error));
process.on("uncaughtExceptionMonitor", (error) => fatal(error, true));
process.on("exit", (code) =>
  fatal(
    Object.assign(new Error(`PostgreSQL task query worker exited (${code})`), {
      code: "pg_query_worker_exited",
    }),
    true,
  ),
);

// Track the actual checkout, including BEGIN, canonical reads and held epoch fences.
// Once cancelled, a client must never be handed to a sibling while a cancel is in flight.
function sessionPool(shared: Pool) {
  const active = new Set<PoolClient>();
  let cancelled = false;
  const connection = {
    async connect() {
      const client = await shared.connect();
      if (cancelled) {
        client.release();
        throw new Error("PostgreSQL session closed during checkout");
      }
      const release = client.release;
      active.add(client);
      client.release = (error) => {
        active.delete(client);
        release(cancelled || error);
      };
      try {
        await ensurePoolDialectCapabilities(shared, client);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
  } as Pool;
  async function interruptQueries() {
    cancelled = true;
    await cancelPgQueries(shared, active);
  }
  return { connection, interruptQueries };
}

port.on("message", (input: PgHostSession) => {
  const query = sessionPool(pool),
    epoch = authority && sessionPool(authority);
  async function release() {
    if (!sessions.delete(session)) return;
    if (failure ? sessions.size > 0 : Atomics.sub(data.count, 0, 1) !== 1) return;
    port.close();
    try {
      await startup.close();
    } finally {
      await Promise.all([pool.end(), authority?.end()]);
    }
  }
  const session = startPgQuerySession(
    { ...input, requestPort: input.responsePort },
    query.connection,
    epoch?.connection ?? null,
    { ownsPools: false, admitLiveRelationCycles: true, startup, onClose: release },
  );
  sessions.add(session);
  input.responsePort.once("close", () => {
    if (!sessions.has(session)) return;
    const phase = Atomics.load(input.ready, 0) === 0 ? input.ready : input.state;
    if (Atomics.compareExchange(phase, 1, 0, -1) !== 1) {
      void query.interruptQueries().catch(consumeKnownError);
      void epoch?.interruptQueries().catch(consumeKnownError);
    }
    void session.close().catch(consumeKnownError).finally(release).catch(consumeKnownError);
  });
  if (failure) session.fail(failure);
});
