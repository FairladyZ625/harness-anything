import type { Pool, PoolClient, QueryResult } from "pg";
import { borrowPostgresCommitWork } from "../postgres/transaction.ts";

import type { PgProjectionCut } from "./pg-task-source.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

interface PinnedReadCut {
  readonly scope: PgProjectionScope;
  readonly repoId: string;
  readonly cut?: PgProjectionCut;
  readonly abortOnError?: boolean;
}

// Only a borrowed client wrapper can carry a pinned cut. Physical pool clients are reused
// across transactions and must never carry a prior session's watermark or reader identity.
const sessionCuts = new WeakMap<PoolClient, PinnedReadCut>();

export function pinnedReadCut(
  client: PoolClient,
  scope: PgProjectionScope,
  readers: readonly string[],
  repoId: string,
) {
  const session = sessionCuts.get(client);
  if (!session || session.repoId !== repoId || session.scope !== scope) return undefined;
  const allowed = session.scope.readers ?? [];
  return allowed.length === readers.length && allowed.every((reader, i) => reader === readers[i])
    ? session.cut
    : undefined;
}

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
export function pgReadSessionPool(owner: () => PoolClient, pinned?: () => PinnedReadCut | undefined): Pool {
  return {
    connect: async () => {
      const client = owner();
      const unlock = await acquireClientLock(client);
      try {
        const active = owner();
        const session = pinned?.();
        const borrowed = borrowPostgresCommitWork(
          await borrowPgReadClient(active, unlock, session?.abortOnError),
          active,
        );
        if (session) sessionCuts.set(borrowed, session);
        return borrowed;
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
  abortOnError = false,
): Promise<PoolClient> {
  // One-shot and writer reads abort the whole owner on error. Explicit sessions
  // support catching an error and continuing, so retain their savepoints.
  const empty = () => Promise.resolve({ rows: [], rowCount: null } as unknown as QueryResult);
  const name = abortOnError ? null : `ha_read_${++nextSavepoint}`;
  if (name) await client.query(`SAVEPOINT ${name}`);
  let ending: Promise<QueryResult> | undefined,
    ended = false,
    returned = false;
  const finish = () =>
    (ending ??= (
      name
        ? client.query(`ROLLBACK TO SAVEPOINT ${name}`).then(() => client.query(`RELEASE SAVEPOINT ${name}`))
        : empty()
    ).finally(() => {
      ended = true;
    }));
  return {
    query: (query: string, values?: readonly unknown[]) => {
      const normalized = query.trim().replace(/;$/u, "").toUpperCase();
      if (/^BEGIN(?:\s|$)/u.test(normalized)) return empty();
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
