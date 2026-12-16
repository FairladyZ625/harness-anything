import type { PoolClient } from "pg";
import { readPgRelationCycleAudit } from "./pg-relation-cycle-audit.ts";
import { findPgRelationCycleWitness } from "./pg-relation-cycle-admission.ts";
import { withPostgresTransaction } from "../postgres/transaction.ts";
import {
  readRelationsInTransaction,
  readEntityVersionWitnesses,
  readVersionedRelationsInTransaction,
  type PgRelationQuery,
} from "./pg-relation-queries.ts";
import { readCutInTransaction } from "./pg-event-queries.ts";
import { checkedPageLimit } from "./pg-query-page.ts";
import type { PgTaskProjectionSourceOptions } from "./pg-task-source.ts";
import type { AsyncQueries } from "./pg-runtime-dispatch-queries.ts";
import { decodePageCursor, encodePageCursor } from "../projection/iso-timestamp-sql.ts";

export type PgRelationPortQueries = AsyncQueries<
  | "readTaskRelations"
  | "readTaskRelationsByTargets"
  | "readTaskRelationsBySources"
  | "readEntityVersionWitness"
  | "readEntityVersionWitnessBatch"
  | "readRelationEdge"
  | "readRelationQuery"
  | "readRelationCycleAudit"
  | "readRelationCycleAdmission"
> & {
  readonly readTaskRelationsBySourceTypes: (
    refs: readonly string[],
    types: readonly string[],
  ) => ReturnType<AsyncQueries<"readTaskRelationsBySources">["readTaskRelationsBySources"]>;
};
export function pgRelationPortQueries(options: PgTaskProjectionSourceOptions): PgRelationPortQueries {
  const { scope } = options,
    readers = [...(scope.readers ?? [])];
  const read = <Result>(operation: (client: PoolClient) => Promise<Result>) =>
    withPostgresTransaction(options.pool, operation, scope, { isolationLevel: "repeatable read" });
  const relationRead = (query: PgRelationQuery) =>
    read(async (client) => ({
      ...(await readCutInTransaction(client, scope, readers, options.repoId)),
      rows: await readRelationsInTransaction(client, scope, readers, query),
    }));
  return {
    readTaskRelations: () => relationRead({ taskOwned: true }),
    readTaskRelationsBySourceTypes: (refs, types) => {
      checkedRefs(refs, "relation source batch");
      return relationRead({ sources: refs, sourceRelationTypes: types });
    },
    readTaskRelationsByTargets: (refs, relationType) =>
      read(async (client) => {
        checkedRefs(refs, "relation target batch");
        return {
          ...(await readCutInTransaction(client, scope, readers, options.repoId)),
          rows: await readRelationsInTransaction(client, scope, readers, { targets: refs, relationType }),
        };
      }),
    readTaskRelationsBySources: (refs, relationType) =>
      read(async (client) => {
        checkedRefs(refs, "relation source batch");
        return {
          ...(await readCutInTransaction(client, scope, readers, options.repoId)),
          rows: await readRelationsInTransaction(client, scope, readers, { sources: refs, relationType }),
        };
      }),
    readEntityVersionWitness: (ref) =>
      read(async (client) => (await readEntityVersionWitnesses(client, scope, readers, [ref])).get(ref)!),
    readEntityVersionWitnessBatch: (refs) =>
      read(async (client) => {
        checkedRefs(refs, "entity witness batch");
        const witnesses = await readEntityVersionWitnesses(client, scope, readers, refs);
        return refs.map((ref) => witnesses.get(ref)!);
      }),
    readRelationEdge: (id) =>
      read(
        async (client) =>
          (await readVersionedRelationsInTransaction(client, scope, readers, { relationId: id }))[0] ?? null,
      ),
    readRelationQuery: (query = {}) =>
      read(async (client) => {
        const paged = query.limit !== undefined || query.cursor !== undefined,
          limit = query.limit === undefined ? (paged ? 100 : null) : checkedPageLimit(query.limit),
          cursor = query.cursor === undefined ? undefined : decodePageCursor(query.cursor, 1)[0],
          filtered = await readRelationsInTransaction(client, scope, readers, {
            ...query,
            ...(cursor === undefined ? {} : { afterRelationId: cursor }),
            ...(limit === null ? { limit: undefined } : { limit: limit + 1 }),
          }),
          rows = limit === null ? filtered : filtered.slice(0, limit),
          last = rows.at(-1);
        return {
          ...(await readCutInTransaction(client, scope, readers, options.repoId)),
          rows,
          ...(limit === null
            ? {}
            : {
                page: {
                  limit,
                  cursor: query.cursor ?? null,
                  nextCursor: filtered.length > limit && last ? encodePageCursor([last.relationId]) : null,
                },
              }),
        };
      }),
    readRelationCycleAudit: () =>
      read(async (client) => ({
        ...(await readCutInTransaction(client, scope, readers, options.repoId)),
        ...(await readPgRelationCycleAudit(client, scope)),
      })),
    readRelationCycleAdmission: (candidate) =>
      read(async (client) => ({
        ...(await readCutInTransaction(client, scope, readers, options.repoId)),
        witness: await findPgRelationCycleWitness(client, scope, candidate, readers),
      })),
  };
}

function checkedRefs(refs: readonly string[], label: string): void {
  if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string" || ref.length === 0))
    throw new Error(`${label} requires non-empty string refs`);
}
