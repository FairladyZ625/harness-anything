import type { Pool, PoolClient, QueryResult } from "pg";
import { borrowPostgresCommitWork } from "../postgres/transaction.ts";

const clientLocks = new WeakMap<PoolClient, Promise<void>>();

async function acquireClientLock(client: PoolClient): Promise<() => void> {
  const previous = clientLocks.get(client) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  clientLocks.set(client, tail);
  await previous;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
  };
}

/** Adapt one physical snapshot to the projection source's transaction calls, serialized per client. */
export function pgReadSessionPool(owner: () => PoolClient): Pool {
  return {
    connect: async () => {
      const client = owner();
      const unlock = await acquireClientLock(client);
      try {
        const active = owner();
        return borrowPostgresCommitWork(await borrowPgReadClient(active, unlock), active);
      } catch (error) {
        unlock();
        throw error;
      }
    },
  } as Pool;
}

let nextSavepoint = 0;
/** A nested read borrows the caller's snapshot; rollback also restores its scope GUCs. */
export async function borrowPgReadClient(
  client: PoolClient,
  onRelease: () => void = () => undefined,
): Promise<PoolClient> {
  const name = `ha_read_${++nextSavepoint}`;
  await client.query(`SAVEPOINT ${name}`);
  let ending: Promise<QueryResult> | undefined,
    ended = false,
    returned = false;
  const finish = () =>
    (ending ??= client
      .query(`ROLLBACK TO SAVEPOINT ${name}`)
      .then(() => client.query(`RELEASE SAVEPOINT ${name}`))
      .finally(() => {
        ended = true;
      }));
  return {
    query: (query: string, values?: readonly unknown[]) => {
      const normalized = query.trim().replace(/;$/u, "").toUpperCase();
      if (/^BEGIN(?:\s|$)/u.test(normalized))
        return Promise.resolve({ rows: [], rowCount: null } as unknown as QueryResult);
      if (normalized === "COMMIT" || normalized === "ROLLBACK") return finish();
      return client.query(query, values as unknown[]);
    },
    on: client.on.bind(client),
    removeListener: client.removeListener.bind(client),
    release: (error?: Error | boolean) => {
      if (returned) return;
      returned = true;
      if (ended || error) {
        onRelease();
        return;
      }
      if (ending) {
        void ending.then(onRelease, onRelease);
        return;
      }
      return finish().then(onRelease, (failure) => {
        onRelease();
        throw failure;
      });
    },
  } as unknown as PoolClient;
}
