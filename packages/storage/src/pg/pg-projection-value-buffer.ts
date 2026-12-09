import type { PoolClient } from "pg";
import type { LeaseInterval } from "@harness-anything/kernel";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import { canonicalJson } from "../projection/iso-timestamp-sql.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

export const PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES = 50_000;
const PG_PROJECTION_VALUE_FLUSH_CHUNK = 100;
const PG_PROJECTION_VALUE_QUERY_CHUNK = 2_000;

const BUFFERED_EXACT_MODELS = new Set<string>([
  "runtime-session",
  "lease-interval",
  "runtime-installation",
  "squad-run",
  "pin",
  "preset",
  "runtime-dispatch-key",
  "relation-write",
  "kb-document",
  "peer-request",
  "peer-request-list",
  "inbox-item",
  "inbox-dedupe",
  "inbox-queue",
  "inbox-history",
  "dispatch-lifecycle-group",
  "dispatch-lifecycle-session",
  "dispatch-lifecycle-dispatch",
  "dispatch-lifecycle-active",
  "dispatch-lifecycle-execution",
  "dispatch-lifecycle-task",
  "dispatch-lifecycle-task-lease",
]);

const OWNER_INDEXED_MODELS = new Set<string>([
  "dispatch-lifecycle-execution",
  "dispatch-lifecycle-task",
  "entity:execution",
  "entity:review",
]);

export function isBufferedProjectionValueModel(model: string): boolean {
  return (
    model !== "document" &&
    model !== "document-history" &&
    (BUFFERED_EXACT_MODELS.has(model) || model.startsWith("entity:") || model.startsWith("artifact:"))
  );
}

function unsetMap<Key, Value>(map: Map<Key, Value>, key: Key): boolean {
  return Reflect.apply(Map.prototype.delete, map, [key]) as boolean;
}

function unsetSet<Value>(set: Set<Value>, member: Value): boolean {
  return Reflect.apply(Set.prototype.delete, set, [member]) as boolean;
}

function unsetWeakMap<Key extends WeakKey, Value>(map: WeakMap<Key, Value>, key: Key): boolean {
  return Reflect.apply(WeakMap.prototype.delete, map, [key]) as boolean;
}

type BufferedEntry =
  | {
      readonly kind: "put";
      readonly model: string;
      readonly entityId: string;
      readonly ownerId: string;
      readonly revision: number;
      readonly readers: readonly string[];
      readonly serialized: string;
    }
  | {
      readonly kind: "delete";
      readonly model: string;
      readonly entityId: string;
      readonly ownerId: string;
    };

function entryKey(model: string, ownerId: string, entityId: string): string {
  return `${model.length}:${model}:${ownerId.length}:${ownerId}:${entityId}`;
}

function modelEntityKey(model: string, entityId: string): string {
  return `${model.length}:${model}:${entityId}`;
}

function modelOwnerKey(model: string, ownerId: string): string {
  return `${model.length}:${model}:${ownerId}`;
}

function readersMatch(rowReaders: readonly string[], queryReaders: readonly string[] | undefined): boolean {
  if (!queryReaders || queryReaders.length === 0) return true;
  if (rowReaders.length === 0) return false;
  for (const reader of queryReaders) if (rowReaders.includes(reader)) return true;
  return false;
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function addToIndex(index: Map<string, Set<string>>, key: string, member: string): void {
  let set = index.get(key);
  if (!set) {
    set = new Set();
    index.set(key, set);
  }
  set.add(member);
}

function removeFromIndex(index: Map<string, Set<string>>, key: string, member: string): void {
  const set = index.get(key);
  if (!set) return;
  unsetSet(set, member);
  if (set.size === 0) unsetMap(index, key);
}

/**
 * Bounded write-back coalescing buffer for non-document `ha_projection_values` rows during
 * `rebuildPgProjectionStream`. Eliminates intermediate dead tuples and repeated regex trigger work
 * while preserving exact read-through visibility and single-transaction rollback compatibility.
 */
export class PgProjectionValueBuffer {
  readonly tenantId: string;
  readonly projectId: string;
  readonly policyEpoch: number;
  readonly maxEntries: number;
  private readonly entries = new Map<string, BufferedEntry>();
  private readonly entityOwners = new Map<string, Set<string>>();
  private readonly ownerEntities = new Map<string, Set<string>>();
  private readonly leaseIntervalsByTask = new Map<string, Set<string>>();
  private _hasFlushed = false;

  constructor(
    scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
    maxEntries = PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES,
  ) {
    this.tenantId = scope.tenantId;
    this.projectId = scope.projectId;
    this.policyEpoch = scope.policyEpoch;
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  get hasFlushed(): boolean {
    return this._hasFlushed;
  }

  matchesScope(scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">): boolean {
    return (
      scope.tenantId === this.tenantId && scope.projectId === this.projectId && scope.policyEpoch === this.policyEpoch
    );
  }

  put(
    scope: PgProjectionScope,
    model: string,
    entityId: string,
    ownerId: string,
    revision: number,
    value: unknown,
  ): void {
    const key = entryKey(model, ownerId, entityId),
      existing = this.entries.get(key);
    if (existing?.kind === "put" && existing.revision > revision) return;
    this.entries.set(key, {
      kind: "put",
      model,
      entityId,
      ownerId,
      revision,
      readers: [...(scope.readers ?? [])],
      serialized: canonicalJson(value),
    });
    if (model.startsWith("entity:")) addToIndex(this.entityOwners, modelEntityKey(model, entityId), ownerId);
    if (OWNER_INDEXED_MODELS.has(model)) addToIndex(this.ownerEntities, modelOwnerKey(model, ownerId), entityId);
    if (model === "lease-interval") addToIndex(this.leaseIntervalsByTask, ownerId, entityId);
  }

  erase(model: string, entityId: string, ownerId: string): void {
    const key = entryKey(model, ownerId, entityId);
    if (!this._hasFlushed) {
      unsetMap(this.entries, key);
      if (model.startsWith("entity:")) removeFromIndex(this.entityOwners, modelEntityKey(model, entityId), ownerId);
      if (OWNER_INDEXED_MODELS.has(model)) removeFromIndex(this.ownerEntities, modelOwnerKey(model, ownerId), entityId);
      if (model === "lease-interval") removeFromIndex(this.leaseIntervalsByTask, ownerId, entityId);
      return;
    }
    this.entries.set(key, { kind: "delete", model, entityId, ownerId });
    if (model.startsWith("entity:")) addToIndex(this.entityOwners, modelEntityKey(model, entityId), ownerId);
    if (OWNER_INDEXED_MODELS.has(model)) addToIndex(this.ownerEntities, modelOwnerKey(model, ownerId), entityId);
    if (model === "lease-interval") addToIndex(this.leaseIntervalsByTask, ownerId, entityId);
  }

  getExact<Value>(
    model: string,
    entityId: string,
    ownerId: string,
    readers: readonly string[] | undefined,
  ): { readonly resolved: boolean; readonly value: Value | null } {
    const entry = this.entries.get(entryKey(model, ownerId, entityId));
    if (entry) {
      if (entry.kind === "delete" || !readersMatch(entry.readers, readers)) return { resolved: true, value: null };
      return { resolved: true, value: JSON.parse(entry.serialized) as Value };
    }
    if (!this._hasFlushed) return { resolved: true, value: null };
    return { resolved: false, value: null };
  }

  async getLatestOwner<Value>(
    client: PoolClient,
    scope: PgProjectionScope,
    model: string,
    entityId: string,
  ): Promise<Value | null> {
    const candidates = new Map<string, string>(),
      bufferedOwners = this.collectBufferedOwners(model, entityId);
    if (this._hasFlushed) {
      const result = await client.query<{ owner_id: string; value: string }>(
        `SELECT owner_id, value FROM ha_projection_values
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND entity_id=$5
           AND (cardinality($6::text[])=0 OR readers && $6::text[])`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, model, entityId, [...(scope.readers ?? [])]],
      );
      for (const row of result.rows) candidates.set(row.owner_id, row.value);
    }
    for (const ownerId of bufferedOwners) {
      const entry = this.entries.get(entryKey(model, ownerId, entityId));
      if (!entry || entry.kind === "delete" || !readersMatch(entry.readers, scope.readers))
        unsetMap(candidates, ownerId);
      else candidates.set(ownerId, entry.serialized);
    }
    let bestOwner: string | null = null,
      bestValue: string | null = null;
    for (const [ownerId, value] of candidates) {
      if (bestOwner === null || ownerId > bestOwner) {
        bestOwner = ownerId;
        bestValue = value;
      }
    }
    return bestValue === null ? null : (JSON.parse(bestValue) as Value);
  }

  async readEntityProjections<Value>(
    client: PoolClient,
    scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
    readers: readonly string[],
    model: string,
    entityIds: readonly string[],
  ): Promise<ReadonlyMap<string, Value>> {
    const result = new Map<string, Value>();
    if (entityIds.length === 0) return result;
    const perEntity = new Map<string, Map<string, string>>();
    if (this._hasFlushed) {
      for (let offset = 0; offset < entityIds.length; offset += PG_PROJECTION_VALUE_QUERY_CHUNK) {
        const chunk = entityIds.slice(offset, offset + PG_PROJECTION_VALUE_QUERY_CHUNK),
          rows = await client.query<{ entity_id: string; owner_id: string; value: string }>(
            `SELECT entity_id, owner_id, value FROM ha_projection_values
             WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4
               AND entity_id = ANY($5::text[])
               AND (cardinality($6::text[])=0 OR readers && $6::text[])`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, model, chunk, [...readers]],
          );
        for (const row of rows.rows) {
          let owners = perEntity.get(row.entity_id);
          if (!owners) {
            owners = new Map();
            perEntity.set(row.entity_id, owners);
          }
          owners.set(row.owner_id, row.value);
        }
      }
    }
    for (const entityId of entityIds) {
      const bufferedOwners = this.entityOwners.get(modelEntityKey(model, entityId));
      if (bufferedOwners) {
        let owners = perEntity.get(entityId);
        if (!owners) {
          owners = new Map();
          perEntity.set(entityId, owners);
        }
        for (const ownerId of bufferedOwners) {
          const entry = this.entries.get(entryKey(model, ownerId, entityId));
          if (!entry || entry.kind === "delete" || !readersMatch(entry.readers, readers)) unsetMap(owners, ownerId);
          else owners.set(ownerId, entry.serialized);
        }
      }
      const owners = perEntity.get(entityId);
      if (!owners || owners.size === 0) continue;
      let bestOwner: string | null = null,
        bestValue: string | null = null;
      for (const [ownerId, value] of owners) {
        if (bestOwner === null || ownerId > bestOwner) {
          bestOwner = ownerId;
          bestValue = value;
        }
      }
      if (bestValue !== null) result.set(entityId, JSON.parse(bestValue) as Value);
    }
    return result;
  }

  async listOwnerEntityIds(
    client: PoolClient,
    scope: PgProjectionScope,
    model: string,
    owners: readonly string[],
  ): Promise<readonly string[]> {
    if (owners.length === 0) return [];
    const byOwner = new Map<string, Set<string>>();
    if (this._hasFlushed) {
      const rows = await client.query<{ owner_id: string; entity_id: string }>(
        `SELECT owner_id, entity_id FROM ha_projection_values
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           AND model=$4 AND owner_id = ANY($5::text[])`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, model, [...owners]],
      );
      for (const row of rows.rows) addToIndex(byOwner, row.owner_id, row.entity_id);
    }
    for (const ownerId of owners) {
      const buffered = this.ownerEntities.get(modelOwnerKey(model, ownerId));
      if (!buffered) continue;
      for (const entityId of buffered) {
        const entry = this.entries.get(entryKey(model, ownerId, entityId));
        if (!entry || entry.kind === "delete") removeFromIndex(byOwner, ownerId, entityId);
        else addToIndex(byOwner, ownerId, entityId);
      }
    }
    const ids: string[] = [];
    for (const ownerIds of byOwner.values()) for (const id of ownerIds) ids.push(id);
    ids.sort(compareCodePoint);
    return ids;
  }

  async listOwnerValues<Value>(
    client: PoolClient,
    scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
    model: string,
    owners: readonly string[],
    readers: readonly string[] = [],
  ): Promise<ReadonlyMap<string, readonly Value[]>> {
    const result = new Map<string, Value[]>();
    if (owners.length === 0) return result;
    const perOwner = new Map<string, Map<string, string>>();
    if (this._hasFlushed) {
      const rows = await client.query<{ owner_id: string; entity_id: string; value: string }>(
        `SELECT owner_id, entity_id, value FROM ha_projection_values
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           AND model=$4 AND owner_id = ANY($5::text[])
           AND (cardinality($6::text[])=0 OR readers && $6::text[])`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, model, [...owners], [...readers]],
      );
      for (const row of rows.rows) {
        let entities = perOwner.get(row.owner_id);
        if (!entities) {
          entities = new Map();
          perOwner.set(row.owner_id, entities);
        }
        entities.set(row.entity_id, row.value);
      }
    }
    for (const ownerId of owners) {
      const buffered = this.ownerEntities.get(modelOwnerKey(model, ownerId));
      if (!buffered) continue;
      let entities = perOwner.get(ownerId);
      if (!entities) {
        entities = new Map();
        perOwner.set(ownerId, entities);
      }
      for (const entityId of buffered) {
        const entry = this.entries.get(entryKey(model, ownerId, entityId));
        if (!entry || entry.kind === "delete" || !readersMatch(entry.readers, readers)) unsetMap(entities, entityId);
        else entities.set(entityId, entry.serialized);
      }
    }
    for (const [ownerId, entities] of perOwner) {
      if (entities.size === 0) continue;
      const values: Value[] = [];
      for (const serialized of entities.values()) values.push(JSON.parse(serialized) as Value);
      result.set(ownerId, values);
    }
    return result;
  }

  async listOpenLeaseIntervals(
    client: PoolClient,
    scope: PgProjectionScope,
    taskId: string,
    executionId: string,
  ): Promise<readonly LeaseInterval[]> {
    const byId = new Map<string, LeaseInterval>();
    if (this._hasFlushed) {
      const rows = await client.query<{ entity_id: string; value: string }>(
        `SELECT entity_id, value FROM ha_projection_values
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           AND model='lease-interval' AND owner_id=$4 AND execution_id=$5 AND interval_open
           AND (cardinality($6::text[])=0 OR readers && $6::text[])`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, taskId, executionId, [...(scope.readers ?? [])]],
      );
      for (const row of rows.rows) byId.set(row.entity_id, JSON.parse(row.value) as LeaseInterval);
    }
    const bufferedIds = this.leaseIntervalsByTask.get(taskId);
    if (bufferedIds) {
      for (const entityId of bufferedIds) {
        const entry = this.entries.get(entryKey("lease-interval", taskId, entityId));
        if (!entry || entry.kind === "delete" || !readersMatch(entry.readers, scope.readers)) {
          unsetMap(byId, entityId);
          continue;
        }
        const interval = JSON.parse(entry.serialized) as LeaseInterval;
        if (interval.executionId === executionId && interval.releasedRevision === null) byId.set(entityId, interval);
        else unsetMap(byId, entityId);
      }
    }
    return [...byId.values()].sort((left, right) => left.acquiredRevision - right.acquiredRevision);
  }

  async flushIfNeeded(client: PoolClient): Promise<void> {
    if (this.entries.size >= this.maxEntries) await this.flush(client);
  }

  async flush(client: PoolClient): Promise<void> {
    if (this.entries.size === 0) return;
    const deletes: Extract<BufferedEntry, { readonly kind: "delete" }>[] = [],
      puts: Extract<BufferedEntry, { readonly kind: "put" }>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.kind === "delete") deletes.push(entry);
      else puts.push(entry);
    }
    const capabilities = getClientDialectCapabilities(client);
    if (deletes.length > 0) {
      if (capabilities.supportsOnConflict) {
        for (let offset = 0; offset < deletes.length; offset += PG_PROJECTION_VALUE_FLUSH_CHUNK) {
          const chunk = deletes.slice(offset, offset + PG_PROJECTION_VALUE_FLUSH_CHUNK),
            params: unknown[] = [this.tenantId, this.projectId, this.policyEpoch],
            tuples: string[] = [];
          for (const entry of chunk) {
            const base = params.length;
            tuples.push(`($${base + 1}::text,$${base + 2}::text,$${base + 3}::text)`);
            params.push(entry.model, entry.ownerId, entry.entityId);
          }
          await client.query(
            `DELETE FROM ha_projection_values
             WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
               AND (model, owner_id, entity_id) IN (${tuples.join(",")})`,
            params,
          );
        }
      } else {
        for (const entry of deletes)
          await client.query(
            `DELETE FROM ha_projection_values
             WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND entity_id=$5 AND owner_id=$6`,
            [this.tenantId, this.projectId, this.policyEpoch, entry.model, entry.entityId, entry.ownerId],
          );
      }
    }
    if (puts.length > 0) {
      if (capabilities.supportsOnConflict) {
        for (let offset = 0; offset < puts.length; offset += PG_PROJECTION_VALUE_FLUSH_CHUNK) {
          const chunk = puts.slice(offset, offset + PG_PROJECTION_VALUE_FLUSH_CHUNK),
            params: unknown[] = [this.tenantId, this.projectId, this.policyEpoch],
            values: string[] = [];
          for (const entry of chunk) {
            const base = params.length;
            values.push(
              `($1::text,$2::text,$3::bigint,$${base + 1}::text[],$${base + 2}::text,$${base + 3}::text,$${base + 4}::text,$${base + 5}::bigint,$${base + 6}::text,NULL::text)`,
            );
            params.push(
              [...entry.readers],
              entry.model,
              entry.entityId,
              entry.ownerId,
              entry.revision,
              entry.serialized,
            );
          }
          await client.query(
            `INSERT INTO ha_projection_values
               (tenant_id,project_id,policy_epoch,readers,model,entity_id,owner_id,workspace_revision,value,document_metadata)
             VALUES ${values.join(",")}
             ON CONFLICT (tenant_id,project_id,policy_epoch,model,owner_id,entity_id)
             DO UPDATE SET
               readers = excluded.readers,
               workspace_revision = excluded.workspace_revision,
               value = excluded.value,
               document_metadata = excluded.document_metadata
             WHERE ha_projection_values.workspace_revision <= excluded.workspace_revision`,
            params,
          );
        }
      } else {
        const sql = dialectUpsertValuesSql(capabilities, {
          table: "ha_projection_values",
          columns: [
            { name: "tenant_id", valueSql: "$1::text" },
            { name: "project_id", valueSql: "$2::text" },
            { name: "policy_epoch", valueSql: "$3::bigint" },
            { name: "readers", valueSql: "$4::text[]" },
            { name: "model", valueSql: "$5::text" },
            { name: "entity_id", valueSql: "$6::text" },
            { name: "owner_id", valueSql: "$7::text" },
            { name: "workspace_revision", valueSql: "$8::bigint" },
            { name: "value", valueSql: "$9::text" },
            { name: "document_metadata", valueSql: "NULL::text" },
          ],
          conflictColumns: ["tenant_id", "project_id", "policy_epoch", "model", "owner_id", "entity_id"],
          updates: [
            { column: "readers", valueSql: "excluded.readers" },
            { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
            { column: "value", valueSql: "excluded.value" },
            { column: "document_metadata", valueSql: "excluded.document_metadata" },
          ],
          whereSql: "ha_projection_values.workspace_revision <= excluded.workspace_revision",
        });
        for (const entry of puts)
          await client.query(sql, [
            this.tenantId,
            this.projectId,
            this.policyEpoch,
            [...entry.readers],
            entry.model,
            entry.entityId,
            entry.ownerId,
            entry.revision,
            entry.serialized,
          ]);
      }
    }
    this.entries.clear();
    this.entityOwners.clear();
    this.ownerEntities.clear();
    this.leaseIntervalsByTask.clear();
    this._hasFlushed = true;
  }

  private collectBufferedOwners(model: string, entityId: string): ReadonlySet<string> {
    if (model.startsWith("entity:")) return this.entityOwners.get(modelEntityKey(model, entityId)) ?? new Set();
    const owners = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.model === model && entry.entityId === entityId) owners.add(entry.ownerId);
    }
    return owners;
  }
}

const activeClientBuffers = new WeakMap<PoolClient, PgProjectionValueBuffer>();

export function attachPgProjectionValueBuffer(client: PoolClient, buffer: PgProjectionValueBuffer): void {
  activeClientBuffers.set(client, buffer);
}

export function detachPgProjectionValueBuffer(client: PoolClient): void {
  unsetWeakMap(activeClientBuffers, client);
}

export function getActivePgProjectionValueBuffer(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
): PgProjectionValueBuffer | null {
  const buffer = activeClientBuffers.get(client);
  return buffer && buffer.matchesScope(scope) ? buffer : null;
}
