import type { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import { setClientDialectCapabilities, STANDARD_POSTGRES_DIALECT_CAPABILITIES } from "../../src/postgres/dialect.ts";
import {
  cloneState,
  createEmptyState,
  jsonbNormalize,
  readersOverlap,
  scopeKey,
  type InMemoryDecisionRow,
  type InMemoryFactRow,
  type InMemoryMetaRow,
  type InMemoryPgState,
  type InMemoryProjectionValueRow,
  type InMemoryRelationRow,
  type InMemoryTaskSnapshotRow,
} from "./in-memory-pg-state.ts";
import { handleInMemoryQueryModels } from "./in-memory-pg-query-models.ts";

export {
  jsonbNormalize,
  type InMemoryDecisionRow,
  type InMemoryFactRow,
  type InMemoryMetaRow,
  type InMemoryPgState,
  type InMemoryProjectionValueRow,
  type InMemoryRelationRow,
  type InMemoryTaskSnapshotRow,
};

export interface InMemoryPgHarness {
  readonly pool: Pool;
  readonly client: PoolClient;
  state: InMemoryPgState;
  reset(): void;
}

export function createInMemoryPgHarness(): InMemoryPgHarness {
  let activeState = createEmptyState();
  let txSnapshot: InMemoryPgState | null = null;
  let txXact = 1;

  const markDirty = (st: InMemoryPgState, tenantId: string, projectId: string, policyEpoch: number, ref: string) => {
    const k = `${tenantId}\0${projectId}\0${policyEpoch}\0${ref}`;
    st.dirtyFreshness.set(k, {
      tenant_id: tenantId,
      project_id: projectId,
      policy_epoch: policyEpoch,
      ref,
      xact: txXact,
    });
  };

  const query = async (
    sqlText: string,
    params: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    const sql = sqlText.replace(/\s+/gu, " ").trim();
    const st = activeState;

    // Transaction control & dialect probes
    if (/^BEGIN\b/iu.test(sql)) {
      txSnapshot = cloneState(st);
      st.currentXact += 1;
      txXact = st.currentXact;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "COMMIT") {
      txSnapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "ROLLBACK") {
      if (txSnapshot !== null) {
        activeState = txSnapshot;
        txSnapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("SET LOCAL ") || sql.startsWith("SELECT set_config(") || sql.startsWith("ANALYZE ")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("current_setting('server_version')")) {
      return {
        rows: [
          {
            version_text: "PostgreSQL 16.0",
            server_version: "16.0",
            server_version_num: 160000,
            sql_compatibility: null,
            has_pg_lsn: true,
            has_xid8: true,
            has_wal_flush_lsn: true,
            has_xlog_location: false,
            has_current_setting_2arg: true,
            has_gen_random_uuid: true,
            has_starts_with: true,
            has_cardinality: true,
            has_to_regclass: true,
            has_row_security_active: true,
            has_jsonb_to_recordset: true,
            has_jsonb_build_object: true,
            has_jsonb_set: true,
            has_transaction_timeout: true,
            has_rolbypassrls: true,
            has_stat_rep_flush_lsn: true,
            has_stat_rep_receiver_flush: true,
            has_pg_policies: true,
            has_pg_rlspolicies: false,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.startsWith("SELECT pg_notify(") || sql.startsWith("SELECT pg_advisory_xact_lock(")) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("WITH RECURSIVE reach(node_ref, path_nodes, path_ids, depth) AS")) {
      const [t, p, ep, relationType, relationId, sourceRef, targetRef, readers] = params as [
        string,
        string,
        number,
        string,
        string,
        string,
        string,
        string[],
      ];
      const bySource = new Map<string, InMemoryRelationRow[]>();
      for (const r of st.relations.values()) {
        if (
          r.tenant_id !== t ||
          r.project_id !== p ||
          r.policy_epoch !== ep ||
          r.relation_type !== relationType ||
          r.relation_state !== "active" ||
          r.value.direction !== "directed" ||
          r.relation_id === relationId ||
          !readersOverlap(r.readers, readers)
        )
          continue;
        const list = bySource.get(r.source_ref) ?? [];
        list.push(r);
        bySource.set(r.source_ref, list);
      }
      const queue: Array<{ node: string; nodes: string[]; ids: string[] }> = [
        { node: targetRef, nodes: [sourceRef, targetRef], ids: [relationId] },
      ];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const edge of bySource.get(current.node) ?? []) {
          const nextNodes = [...current.nodes, edge.target_ref],
            nextIds = [...current.ids, edge.relation_id];
          if (edge.target_ref === sourceRef) {
            return { rows: [{ path_nodes: nextNodes, path_ids: nextIds }], rowCount: 1 };
          }
          if (!current.nodes.includes(edge.target_ref)) {
            queue.push({ node: edge.target_ref, nodes: nextNodes, ids: nextIds });
          }
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // Writer epochs
    if (sql.startsWith("INSERT INTO ha_repo_writer_epochs")) {
      const repoId = String(params[0]);
      if (!st.writerEpochs.has(repoId)) {
        st.writerEpochs.set(repoId, {
          repo_id: repoId,
          writer_epoch: 0,
          writer_holder_id: null,
          writer_issued_at: null,
          continuity_floor_epoch: null,
          continuity_epoch: null,
          migration_control: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM ha_repo_writer_epochs WHERE repo_id=$1")) {
      const row = st.writerEpochs.get(String(params[0]));
      return {
        rows: row
          ? [
              {
                ...row,
                writer_epoch: String(row.writer_epoch),
                continuity_floor_epoch: row.continuity_floor_epoch == null ? null : String(row.continuity_floor_epoch),
                continuity_epoch: row.continuity_epoch == null ? null : String(row.continuity_epoch),
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.startsWith("SELECT MAX(writer_epoch) AS floor FROM ha_repo_heads")) {
      const repoId = String(params[0]);
      let maxEpoch = 0;
      for (const h of st.repoHeads.values()) {
        if (h.repo_id === repoId) maxEpoch = Math.max(maxEpoch, h.writer_epoch);
      }
      return { rows: [{ floor: maxEpoch > 0 ? String(maxEpoch) : null }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=NULL")) {
      const [repoId, epoch] = params as [string, number];
      const existing = st.writerEpochs.get(repoId);
      if (existing) {
        existing.writer_epoch = epoch;
        existing.writer_holder_id = null;
        existing.writer_issued_at = null;
        existing.continuity_floor_epoch = null;
        existing.continuity_epoch = null;
      }
      return { rows: [], rowCount: existing ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE ha_repo_writer_epochs SET writer_epoch=$2")) {
      const [repoId, epoch, holderId, now, continuityFloorEpoch] = params as [
        string,
        number,
        string,
        string,
        number | null | undefined,
      ];
      const existing = st.writerEpochs.get(repoId);
      if (existing) {
        existing.writer_epoch = epoch;
        existing.writer_holder_id = holderId;
        existing.writer_issued_at = now;
        existing.continuity_floor_epoch = continuityFloorEpoch ?? null;
        existing.continuity_epoch = sql.includes("continuity_epoch=$2") ? epoch : existing.continuity_epoch;
      }
      return { rows: [], rowCount: existing ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE ha_repo_writer_epochs SET writer_holder_id=NULL")) {
      const [repoId, holderId] = params as [string, string];
      const existing = st.writerEpochs.get(repoId);
      if (existing && existing.writer_holder_id === holderId) {
        existing.writer_holder_id = null;
        existing.writer_issued_at = null;
        existing.continuity_floor_epoch = null;
        existing.continuity_epoch = null;
      }
      return { rows: [], rowCount: 1 };
    }

    // Repo heads, outcomes, events, blobs, replication positions
    if (
      sql.startsWith("SELECT op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code")
    ) {
      const key = `${params[0]}\0${params[1]}\0${params[2]}\0${params[3]}`;
      const row = st.outcomes.get(key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO ha_repo_heads")) {
      const [tenant_id, project_id, repo_id, readers, policy_epoch] = params as [
        string,
        string,
        string,
        string[],
        number,
      ];
      const key = `${tenant_id}\0${project_id}\0${repo_id}`;
      if (!st.repoHeads.has(key)) {
        st.repoHeads.set(key, {
          tenant_id,
          project_id,
          repo_id,
          revision: 0,
          readers: [...readers],
          policy_epoch,
          head_op_id: null,
          head_event_digest: null,
          head_digest: null,
          writer_holder_id: null,
          writer_epoch: 0,
          replication_history: "hist-1",
          migration_control: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3")) {
      const key = `${params[0]}\0${params[1]}\0${params[2]}`;
      const row = st.repoHeads.get(key);
      return {
        rows: row ? [{ ...row, revision: String(row.revision), writer_epoch: String(row.writer_epoch) }] : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.startsWith("UPDATE ha_repo_heads SET revision=$4")) {
      const [t, p, r, rev, opId, eventDigest, headDigest, holder, epoch, readers, policyEpoch] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
        string,
        number,
        string[],
        number,
      ];
      const row = st.repoHeads.get(`${t}\0${p}\0${r}`)!;
      row.revision = rev;
      row.head_op_id = opId;
      row.head_event_digest = eventDigest;
      row.head_digest = headDigest;
      row.writer_holder_id = holder;
      row.writer_epoch = epoch;
      row.readers = [...readers];
      row.policy_epoch = policyEpoch;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ha_content_blobs")) {
      const [tenant_id, project_id, sha256, size, body, readers, policy_epoch] = params as [
        string,
        string,
        string,
        number,
        Buffer | null,
        string[],
        number,
      ];
      const key = `${tenant_id}\0${project_id}\0${sha256}`;
      if (st.blobs.has(key)) return { rows: [], rowCount: 0 };
      st.blobs.set(key, {
        tenant_id,
        project_id,
        sha256,
        size,
        body: body ? Buffer.from(body) : null,
        readers: [...readers],
        policy_epoch,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT sha256, size FROM ha_content_blobs")) {
      const [tenant, project, shas] = params as [string, string, string[]];
      const rows: Record<string, unknown>[] = [];
      for (const sha of shas) {
        const b = st.blobs.get(`${tenant}\0${project}\0${sha}`);
        if (b) rows.push({ sha256: b.sha256, size: b.size });
      }
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT body, size, storage_backend FROM ha_content_blobs")) {
      const [tenant, project, sha] = params as [string, string, string];
      const b = st.blobs.get(`${tenant}\0${project}\0${sha}`);
      return {
        rows: b ? [{ body: b.body, size: b.size, storage_backend: b.storage_backend ?? null }] : [],
        rowCount: b ? 1 : 0,
      };
    }
    if (sql.startsWith("SELECT path, sha256, revision FROM ha_document_heads")) {
      const [t, p, r, ep, paths] = params as [string, string, string, number, string[]];
      const rows: Record<string, unknown>[] = [];
      for (const docPath of paths) {
        const h = st.documentHeads.get(`${t}\0${p}\0${r}\0${ep}\0${docPath}`);
        if (h) rows.push({ path: h.path, sha256: h.sha256, revision: String(h.revision) });
      }
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("INSERT INTO ha_document_heads")) {
      const [t, p, r, ep, docPath, sha, rev, readers] = params as [
        string,
        string,
        string,
        number,
        string,
        string | null,
        number,
        string[],
      ];
      st.documentHeads.set(`${t}\0${p}\0${r}\0${ep}\0${docPath}`, {
        tenant_id: t,
        project_id: p,
        repo_id: r,
        policy_epoch: ep,
        path: docPath,
        sha256: sha,
        revision: rev,
        readers: [...readers],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ha_events")) {
      const [
        t,
        p,
        r,
        rev,
        opId,
        eventId,
        eventType,
        eventJson,
        summaryJson,
        eventDigest,
        occurredAt,
        actorRefs,
        entityRefs,
        readers,
        ep,
      ] = params;
      const key = `${t}\0${p}\0${r}\0${rev}`;
      st.events.set(key, {
        tenant_id: t,
        project_id: p,
        repo_id: r,
        revision: rev,
        op_id: opId,
        event_id: eventId,
        event_type: eventType,
        event_json: eventJson,
        summary_json: summaryJson,
        default_summary_json: params[16] ?? null,
        event_digest: eventDigest,
        occurred_at: occurredAt,
        actor_refs: actorRefs,
        entity_refs: entityRefs,
        readers,
        policy_epoch: ep,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ha_replication_positions")) {
      const [t, p, r, rev, opId, headDigest, holder, epoch, readers, ep, history] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string,
        number,
        string[],
        number,
        string,
      ];
      const maxSeq = st.replicationPositions
        .filter((x) => x.tenant_id === t && x.project_id === p && x.repo_id === r)
        .reduce((m, x) => Math.max(m, x.sequence), 0);
      const seq = maxSeq + 1;
      st.replicationPositions.push({
        tenant_id: t,
        project_id: p,
        repo_id: r,
        sequence: seq,
        revision: rev,
        last_op_id: opId,
        head_digest: headDigest,
        writer_holder_id: holder,
        writer_epoch: epoch,
        readers: [...readers],
        policy_epoch: ep,
        history,
      });
      return { rows: [{ sequence: String(seq) }], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ha_command_outcomes")) {
      const [
        t,
        p,
        r,
        opId,
        status,
        firstRev,
        lastRev,
        intentDigest,
        intentSummary,
        rejectionCode,
        recordedAt,
        memberOpIds,
        readers,
        ep,
        repSeq,
      ] = params;
      st.outcomes.set(`${t}\0${p}\0${r}\0${opId}`, {
        op_id: opId,
        status,
        first_revision: firstRev,
        last_revision: lastRev,
        intent_digest: intentDigest,
        intent_summary: intentSummary,
        rejection_code: rejectionCode,
        recorded_at: recordedAt,
        member_op_ids: memberOpIds,
        readers,
        policy_epoch: ep,
        replication_sequence: repSeq,
      });
      return { rows: [], rowCount: 1 };
    }
    if (
      sql.includes("SELECT EXISTS(SELECT 1 FROM ha_command_outcomes") &&
      sql.includes("replication_sequence IS NULL")
    ) {
      const [t, p, r] = params as [string, string, string];
      const prefix = `${t}\0${p}\0${r}\0`;
      let hasNull = false;
      for (const [k, v] of st.outcomes.entries()) {
        if (k.startsWith(prefix) && (v.replication_sequence === null || v.replication_sequence === undefined)) {
          hasNull = true;
          break;
        }
      }
      return { rows: [{ has_null_outcomes: hasNull }], rowCount: 1 };
    }
    if (sql.startsWith("WITH snap AS MATERIALIZED ( SELECT h.revision,h.replication_history")) {
      const [t, p, repoId] = params as [string, string, string];
      const h = st.repoHeads.get(`${t}\0${p}\0${repoId}`);
      if (!h) return { rows: [], rowCount: 0 };
      const maxSeq = st.replicationPositions
        .filter((x) => x.tenant_id === t && x.project_id === p && x.repo_id === repoId)
        .reduce((m, x) => Math.max(m, x.sequence), 0);
      const wm = st.syncWatermarks.get(`${t}\0${p}\0${repoId}`);
      return {
        rows: [
          {
            revision: String(h.revision),
            replication_history: h.replication_history,
            readers: h.readers,
            policy_epoch: h.policy_epoch,
            max_seq: String(maxSeq),
            wm_history: wm?.history ?? null,
            wm_rev: wm ? String(wm.confirmed_revision) : null,
            wm_seq: wm ? String(wm.confirmed_sequence) : null,
            can_write: true,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("ha_is_lsn_sync_confirmed")) {
      return { rows: [{ confirmed: true }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ha_repo_sync_watermarks")) {
      const [t, p, r, history, rev, seq] = params as [string, string, string, string, number, number];
      const key = `${t}\0${p}\0${r}`;
      const existing = st.syncWatermarks.get(key);
      if (!existing) {
        st.syncWatermarks.set(key, { history, confirmed_revision: rev, confirmed_sequence: seq });
      } else if (existing.history === history) {
        existing.confirmed_revision = Math.max(existing.confirmed_revision, rev);
        existing.confirmed_sequence = Math.max(existing.confirmed_sequence, seq);
      } else {
        st.syncWatermarks.set(key, { history, confirmed_revision: rev, confirmed_sequence: seq });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE ha_events AS e SET default_summary_json = batch.summary_json")) {
      const [t, p, ep, revisions, opIds, eventIds, summaries] = params as [
        string,
        string,
        number,
        number[],
        string[],
        string[],
        string[],
      ];
      for (let i = 0; i < revisions.length; i += 1) {
        for (const ev of st.events.values()) {
          if (
            ev.tenant_id === t &&
            ev.project_id === p &&
            ev.policy_epoch === ep &&
            Number(ev.revision) === revisions[i] &&
            ev.op_id === opIds[i] &&
            ev.event_id === eventIds[i]
          ) {
            ev.default_summary_json = summaries[i];
          }
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // Rebuild DELETE FROM <table...>
    if (sql.startsWith("DELETE FROM ")) {
      const tableMatch = /^DELETE FROM ([a-z_]+)/iu.exec(sql);
      const table = tableMatch?.[1];
      if (
        table &&
        params.length === 3 &&
        sql.includes("WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3")
      ) {
        const [t, p, ep] = params as [string, string, number];
        const dropScope = <V extends { tenant_id?: string; project_id?: string; policy_epoch?: number }>(
          m: Map<string, V>,
        ) => {
          for (const [k, v] of m.entries()) {
            if (v.tenant_id === t && v.project_id === p && v.policy_epoch === ep) m.delete(k);
          }
        };
        if (table === "ha_task_snapshots") dropScope(st.taskSnapshots);
        else if (table === "ha_decisions") dropScope(st.decisions);
        else if (table === "ha_facts") dropScope(st.facts);
        else if (table === "ha_relations") dropScope(st.relations);
        else if (table === "ha_projection_values") dropScope(st.projectionValues);
        else if (table === "ha_projection_meta") dropScope(st.projectionMeta);
        else if (table === "ha_decision_read_status") st.decisionReadStatus.delete(scopeKey(t, p, ep));
        else if (table === "ha_search_terms") {
          for (const k of st.searchTerms.keys()) if (k.startsWith(scopeKey(t, p, ep))) st.searchTerms.delete(k);
        } else if (table === "ha_decision_positions") st.decisionPositions = [];
        else if (table === "ha_artifact_documents") {
          for (const k of st.artifactDocuments.keys())
            if (k.startsWith(scopeKey(t, p, ep))) st.artifactDocuments.delete(k);
        } else if (table === "ha_artifact_counts") {
          for (const k of st.artifactCounts.keys()) if (k.startsWith(scopeKey(t, p, ep))) st.artifactCounts.delete(k);
        } else if (table === "ha_entity_declaration_heads") dropScope(st.entityDeclarationHeads as never);
        else if (table === "ha_relation_freshness_dirty") dropScope(st.dirtyFreshness);
        else if (table === "ha_event_summary_state") st.eventSummaryState.delete(scopeKey(t, p, ep));
        else if (table === "ha_agents") dropScope(st.agents as never);
        else if (table === "ha_squads") dropScope(st.squads as never);
        return { rows: [], rowCount: 0 };
      }
      if (table === "ha_relation_freshness_dirty") {
        const [t, p, ep] = params as [string, string, number];
        const drained: { ref: string }[] = [];
        for (const [k, v] of st.dirtyFreshness.entries()) {
          if (v.tenant_id === t && v.project_id === p && v.policy_epoch === ep && v.xact === txXact) {
            drained.push({ ref: v.ref });
            st.dirtyFreshness.delete(k);
          }
        }
        return { rows: drained, rowCount: drained.length };
      }
      if (table === "ha_projection_values" && sql.includes("model='materialization-hold'")) {
        const [t, p, ep, entityId] = params as [string, string, number, string];
        for (const [k, v] of st.projectionValues.entries()) {
          if (
            v.tenant_id === t &&
            v.project_id === p &&
            v.policy_epoch === ep &&
            v.model === "materialization-hold" &&
            v.entity_id === entityId
          ) {
            st.projectionValues.delete(k);
          }
        }
        return { rows: [], rowCount: 0 };
      }
      if (table === "ha_projection_values" && sql.includes("AND model=$4 AND entity_id=$5 AND owner_id=$6")) {
        const [t, p, ep, model, entityId, ownerId] = params as [string, string, number, string, string, string];
        const k = `${t}\0${p}\0${ep}\0${model}\0${ownerId}\0${entityId}`;
        const existed = st.projectionValues.delete(k);
        return { rows: [], rowCount: existed ? 1 : 0 };
      }
      if (table === "ha_projection_values" && sql.includes("AND (model, owner_id, entity_id) IN")) {
        const [t, p, ep] = params as [string, string, number];
        for (let i = 3; i < params.length; i += 3) {
          const k = `${t}\0${p}\0${ep}\0${params[i]}\0${params[i + 1]}\0${params[i + 2]}`;
          st.projectionValues.delete(k);
        }
        return { rows: [], rowCount: 0 };
      }
      if (table === "ha_artifact_documents") {
        const [t, p, ep, paths] = params as [string, string, number, string[]];
        const pathSet = new Set(paths);
        const removed: Record<string, unknown>[] = [];
        for (const [k, v] of st.artifactDocuments.entries()) {
          if (k.startsWith(scopeKey(t, p, ep)) && pathSet.has(v.path)) {
            removed.push({ all_readers: v.all_readers, reader: v.reader, kind: v.kind });
            st.artifactDocuments.delete(k);
          }
        }
        return { rows: removed, rowCount: removed.length };
      }
      if (table === "ha_agents" || table === "ha_squads") {
        const [t, p, ep, id] = params as [string, string, number, string];
        const target = table === "ha_agents" ? st.agents : st.squads;
        target.delete(`${t}\0${p}\0${ep}\0${id}`);
        return { rows: [], rowCount: 1 };
      }
      if (table === "ha_decision_positions") {
        st.decisionPositions = [];
        return { rows: [], rowCount: 0 };
      }
    }
    if (
      sql.startsWith("WITH own_dirty_refs AS ( DELETE FROM ha_relation_freshness_dirty") &&
      !sql.includes("meta AS (INSERT INTO ha_projection_meta")
    ) {
      const [t, p, ep] = params as [string, string, number];
      const drained: { ref: string }[] = [];
      for (const [k, v] of st.dirtyFreshness.entries()) {
        if (v.tenant_id === t && v.project_id === p && v.policy_epoch === ep && v.xact === txXact) {
          drained.push({ ref: v.ref });
          st.dirtyFreshness.delete(k);
        }
      }
      return { rows: drained, rowCount: drained.length };
    }

    // Projection meta queries & upserts
    if (sql.startsWith("SELECT schema_version") && sql.includes("FROM ha_projection_meta")) {
      const [t, p, ep] = params as [string, string, number];
      const row = st.projectionMeta.get(scopeKey(t, p, ep));
      return { rows: row ? [{ schema_version: row.schema_version }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT watermark,entity_declaration_watermark FROM ha_projection_meta")) {
      const [t, p, ep] = params as [string, string, number];
      const row = st.projectionMeta.get(scopeKey(t, p, ep));
      return {
        rows: row
          ? [
              {
                watermark: String(row.watermark),
                entity_declaration_watermark: String(row.entity_declaration_watermark),
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.startsWith("SELECT watermark FROM ha_projection_meta")) {
      const [t, p, ep] = params as [string, string, number];
      const row = st.projectionMeta.get(scopeKey(t, p, ep));
      return { rows: row ? [{ watermark: String(row.watermark) }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("meta AS (INSERT INTO ha_projection_meta")) {
      const [t, p, ep, schemaVer, watermark, sourceRev, explicitDecl] = params as [
        string,
        string,
        number,
        number,
        number,
        number,
        number?,
      ];
      const sk = scopeKey(t, p, ep);
      const existing = st.projectionMeta.get(sk);
      if (!existing) {
        st.projectionMeta.set(sk, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          projection_name: "task/v1",
          schema_version: schemaVer,
          watermark,
          source_revision: sourceRev,
          entity_declaration_watermark: explicitDecl !== undefined ? explicitDecl : watermark <= 1 ? watermark : 0,
          state_digest: null,
        });
      } else {
        const nextEntityDecl =
          explicitDecl !== undefined
            ? explicitDecl
            : existing.entity_declaration_watermark >= existing.watermark &&
                existing.entity_declaration_watermark >= watermark - 1
              ? Math.max(existing.entity_declaration_watermark, watermark)
              : existing.entity_declaration_watermark;
        existing.schema_version = schemaVer;
        existing.watermark = Math.max(existing.watermark, watermark);
        existing.source_revision = Math.max(existing.source_revision, sourceRev);
        existing.entity_declaration_watermark = nextEntityDecl;
      }
      const drained: { ref: string }[] = [];
      for (const [k, v] of st.dirtyFreshness.entries()) {
        if (v.tenant_id === t && v.project_id === p && v.policy_epoch === ep && v.xact === txXact) {
          drained.push({ ref: v.ref });
          st.dirtyFreshness.delete(k);
        }
      }
      return { rows: drained, rowCount: drained.length };
    }
    if (sql.startsWith("UPDATE ha_projection_meta SET state_digest = $1")) {
      const [digest, sourceRev, schemaVer, t, p, ep] = params as [string, number, number, string, string, number];
      const existing = st.projectionMeta.get(scopeKey(t, p, ep));
      if (existing) {
        existing.state_digest = digest;
        existing.source_revision = sourceRev;
        existing.schema_version = schemaVer;
      }
      return { rows: [], rowCount: existing ? 1 : 0 };
    }

    // Decision read status
    if (sql.startsWith("INSERT INTO ha_decision_read_status")) {
      const [t, p, ep] = params as [string, string, number];
      const sk = scopeKey(t, p, ep);
      if (!st.decisionReadStatus.has(sk)) {
        const hasDecisions = [...st.decisions.values()].some(
          (d) => d.tenant_id === t && d.project_id === p && d.policy_epoch === ep,
        );
        st.decisionReadStatus.set(sk, {
          scalar_pending: hasDecisions ? null : 0,
          search_pending: hasDecisions ? null : 0,
          generation: 0,
        });
      }
      return { rows: [], rowCount: 0 };
    }

    // Task snapshots
    if (sql.startsWith("SELECT snapshot, raw_lease FROM ha_task_snapshots")) {
      const [t, p, ep, taskId] = params as [string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      return { rows: row ? [{ snapshot: row.snapshot, raw_lease: row.raw_lease }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT raw_lease FROM ha_task_snapshots")) {
      const [t, p, ep, taskId] = params as [string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      return { rows: row ? [{ raw_lease: row.raw_lease }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM ha_task_snapshots")) {
      const [t, p, ep, now] = params as [string, string, number, string];
      let count = 0;
      for (const row of st.taskSnapshots.values()) {
        if (row.tenant_id !== t || row.project_id !== p || row.policy_epoch !== ep || !row.raw_lease) continue;
        const phase = String(row.raw_lease.phase ?? "");
        const exp = String(row.raw_lease.expiresAt ?? "");
        if (phase !== "released" && phase !== "orphaned" && exp > now) count += 1;
      }
      return { rows: [{ count: String(count) }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE ha_task_snapshots SET raw_lease=$5::jsonb")) {
      const [t, p, ep, taskId, rawLeaseJson] = params as [string, string, number, string, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      if (row) {
        row.raw_lease = jsonbNormalize(JSON.parse(rawLeaseJson)) as Record<string, unknown>;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT snapshot FROM ha_task_snapshots") && sql.includes("ORDER BY task_id")) {
      const [t, p, ep] = params as [string, string, number];
      const rows = [...st.taskSnapshots.values()]
        .filter((r) => r.tenant_id === t && r.project_id === p && r.policy_epoch === ep)
        .sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0))
        .map((r) => ({ snapshot: r.snapshot }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT snapshot FROM ha_task_snapshots")) {
      const [t, p, ep, taskId] = params as [string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      return { rows: row ? [{ snapshot: row.snapshot }] : [], rowCount: row ? 1 : 0 };
    }
    if (
      sql.startsWith("SELECT task_id, workspace_revision::text") ||
      sql.startsWith("SELECT readers, workspace_revision::text, snapshot::text")
    ) {
      const [t, p, ep, taskId] = params as [string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      if (!row) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            readers: row.readers,
            workspace_revision: String(row.workspace_revision),
            snapshot: JSON.stringify(row.snapshot),
            raw_lease: row.raw_lease ? JSON.stringify(row.raw_lease) : null,
            package_path: row.package_path,
            generation: row.generation,
            created_at: row.created_at,
            completed_at: row.completed_at,
            updated_at: row.updated_at,
            latest_submission_commit_sha: row.latest_submission_commit_sha ?? null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.startsWith("SELECT task_id FROM ha_task_snapshots") && sql.includes("package_path=ANY")) {
      const [t, p, ep, packages] = params as [string, string, number, string[]];
      const pkgSet = new Set(packages);
      const rows: { task_id: string }[] = [];
      for (const row of st.taskSnapshots.values()) {
        if (row.tenant_id !== t || row.project_id !== p || row.policy_epoch !== ep) continue;
        if (!row.package_path || !pkgSet.has(row.package_path)) continue;
        if (sql.includes("task_status IN")) {
          const task = row.snapshot.task as Record<string, unknown> | undefined;
          const status = String(task?.status ?? "");
          const disp = String(task?.packageDisposition ?? "active");
          if (status === "done" || status === "cancelled" || disp === "archived") rows.push({ task_id: row.task_id });
        } else {
          rows.push({ task_id: row.task_id });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT task_id FROM ha_task_snapshots WHERE tenant_id=$1")) {
      const [t, p, ep] = params as [string, string, number];
      const rows = [...st.taskSnapshots.values()]
        .filter((r) => r.tenant_id === t && r.project_id === p && r.policy_epoch === ep)
        .map((r) => ({ task_id: r.task_id }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT package_path FROM ha_task_snapshots")) {
      const [t, p, ep, taskId] = params as [string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      return { rows: row ? [{ package_path: row.package_path }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT CASE WHEN snapshot #>>'{task,packageDisposition}'='archived'")) {
      const [t, p, ep, taskId] = params as [string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      if (!row) return { rows: [], rowCount: 0 };
      const task = row.snapshot.task as Record<string, unknown> | undefined;
      const state = task?.packageDisposition === "archived" ? "archived" : String(task?.status ?? "");
      return { rows: [{ state }], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ha_task_snapshots") && !sql.includes("snapshot,raw_lease,package_path")) {
      // Unbuffered single-row upsert (either reduceAndStoreTaskSnapshot or storeTaskBootstrap/storeMigrationImport)
      const [t, p, ep, readers, taskId, rev, snapJson] = params as [
        string,
        string,
        number,
        string[],
        string,
        number,
        string,
      ];
      const isBootstrapOrMigration = params.length === 9 || params.length === 10;
      const rawLeaseJson = isBootstrapOrMigration ? null : (params[10] as string | null);
      const latestSubmissionCommitSha = params.length >= 12 ? (params[11] as string | null) : null;
      const packagePath = params[7] as string | null;
      const occurredAt = params[8] as string;
      const eventType = isBootstrapOrMigration ? "" : (params[9] as string);
      const k = `${t}\0${p}\0${ep}\0${taskId}`;
      const existing = st.taskSnapshots.get(k);
      const normalizedSnap = jsonbNormalize(JSON.parse(snapJson)) as Record<string, unknown>;
      const normalizedLease =
        rawLeaseJson === null ? null : (jsonbNormalize(JSON.parse(rawLeaseJson)) as Record<string, unknown>);
      if (!existing) {
        st.taskSnapshots.set(k, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          readers: [...readers],
          task_id: taskId,
          workspace_revision: rev,
          snapshot: normalizedSnap,
          raw_lease: normalizedLease,
          package_path: packagePath,
          generation: sql.includes("'v0'") ? "v0" : "v1",
          created_at: occurredAt,
          completed_at: eventType === "task_completed" ? occurredAt : null,
          updated_at: params.length === 10 ? (params[9] as string) : occurredAt,
          latest_submission_commit_sha: latestSubmissionCommitSha,
        });
        markDirty(st, t, p, ep, `task/${taskId}`);
      } else if (existing.workspace_revision < rev) {
        existing.readers = [...readers];
        existing.workspace_revision = rev;
        existing.snapshot = normalizedSnap;
        if (!isBootstrapOrMigration) {
          existing.raw_lease = normalizedLease;
          existing.latest_submission_commit_sha = latestSubmissionCommitSha;
        }
        existing.package_path = packagePath ?? existing.package_path;
        existing.completed_at = existing.completed_at ?? (eventType === "task_completed" ? occurredAt : null);
        existing.updated_at = params.length === 10 ? (params[9] as string) : occurredAt;
        markDirty(st, t, p, ep, `task/${taskId}`);
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ha_task_snapshots") && sql.includes("snapshot,raw_lease,package_path")) {
      // Buffered chunk flush: unconditional upsert (buffer already holds final authoritative row)
      const [t, p, ep] = params as [string, string, number];
      const stride = sql.includes("latest_submission_commit_sha") ? 11 : 10;
      for (let i = 3; i < params.length; i += stride) {
        const readers = params[i] as string[];
        const taskId = params[i + 1] as string;
        const rev = params[i + 2] as number;
        const snapJson = params[i + 3] as string;
        const rawLeaseJson = params[i + 4] as string | null;
        const packagePath = params[i + 5] as string | null;
        const generation = params[i + 6] as string;
        const createdAt = params[i + 7] as string | null;
        const completedAt = params[i + 8] as string | null;
        const updatedAt = params[i + 9] as string;
        const latestSubmissionCommitSha = stride === 11 ? (params[i + 10] as string | null) : null;
        st.taskSnapshots.set(`${t}\0${p}\0${ep}\0${taskId}`, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          readers: [...readers],
          task_id: taskId,
          workspace_revision: rev,
          snapshot: jsonbNormalize(JSON.parse(snapJson)) as Record<string, unknown>,
          raw_lease:
            rawLeaseJson === null ? null : (jsonbNormalize(JSON.parse(rawLeaseJson)) as Record<string, unknown>),
          package_path: packagePath,
          generation,
          created_at: createdAt,
          completed_at: completedAt,
          updated_at: updatedAt,
          latest_submission_commit_sha: latestSubmissionCommitSha,
        });
        markDirty(st, t, p, ep, `task/${taskId}`);
      }
      return { rows: [], rowCount: (params.length - 3) / stride };
    }
    if (sql.startsWith("UPDATE ha_task_snapshots SET snapshot = jsonb_set(snapshot, '{task,pinned}'")) {
      const [pinned, t, p, ep, taskId] = params as [boolean, string, string, number, string];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      if (row && row.snapshot.task && typeof row.snapshot.task === "object") {
        row.snapshot = jsonbNormalize({
          ...row.snapshot,
          task: { ...(row.snapshot.task as object), pinned },
        }) as Record<string, unknown>;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE ha_task_snapshots SET readers = $1::text[], workspace_revision = $2::bigint")) {
      const [readers, rev, snapJson, updatedAt, t, p, ep, taskId] = params as [
        string[],
        number,
        string,
        string,
        string,
        string,
        number,
        string,
      ];
      const row = st.taskSnapshots.get(`${t}\0${p}\0${ep}\0${taskId}`);
      if (row && row.workspace_revision < rev) {
        row.readers = [...readers];
        row.workspace_revision = rev;
        row.snapshot = jsonbNormalize(JSON.parse(snapJson)) as Record<string, unknown>;
        row.updated_at = updatedAt;
        if (params.length >= 9) row.latest_submission_commit_sha = params[8] as string | null;
        markDirty(st, t, p, ep, `task/${taskId}`);
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Facts
    if (sql.startsWith("SELECT value FROM ha_facts")) {
      const [t, p, ep, factId] = params as [string, string, number, string];
      const row = st.facts.get(`${t}\0${p}\0${ep}\0${factId}`);
      return { rows: row ? [{ value: row.value }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT (value->>'archived')::boolean AS archived FROM ha_facts")) {
      const [t, p, ep, factId] = params as [string, string, number, string];
      const row = st.facts.get(`${t}\0${p}\0${ep}\0${factId}`);
      return { rows: row ? [{ archived: Boolean(row.value.archived) }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO ha_facts")) {
      const [t, p, ep, readers, factId, rev, valJson, updatedAt] = params as [
        string,
        string,
        number,
        string[],
        string,
        number,
        string,
        string,
      ];
      const k = `${t}\0${p}\0${ep}\0${factId}`;
      const existing = st.facts.get(k);
      const normalized = jsonbNormalize(JSON.parse(valJson)) as Record<string, unknown>;
      if (!existing) {
        st.facts.set(k, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          readers: [...readers],
          fact_id: factId,
          workspace_revision: rev,
          value: normalized,
          updated_at: updatedAt,
        });
        markDirty(st, t, p, ep, `fact/${factId}`);
      } else if (existing.workspace_revision < rev) {
        existing.readers = [...readers];
        existing.workspace_revision = rev;
        existing.value = normalized;
        existing.updated_at = updatedAt;
        markDirty(st, t, p, ep, `fact/${factId}`);
      }
      return { rows: [], rowCount: 1 };
    }

    // Decisions
    if (sql.startsWith("SELECT value FROM ha_decisions")) {
      const [t, p, ep, decId] = params as [string, string, number, string];
      const row = st.decisions.get(`${t}\0${p}\0${ep}\0${decId}`);
      return { rows: row ? [{ value: row.value }] : [], rowCount: row ? 1 : 0 };
    }
    if (
      sql.startsWith(
        "SELECT value->>'state' AS state, COALESCE(value->>'decisionClass', 'ordinary') AS decision_class FROM ha_decisions",
      )
    ) {
      const [t, p, ep, decId] = params as [string, string, number, string];
      const row = st.decisions.get(`${t}\0${p}\0${ep}\0${decId}`);
      return {
        rows: row
          ? [
              {
                state: row.value.state,
                decision_class: row.value.decisionClass ?? "ordinary",
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.startsWith("SELECT value->>'state' AS state FROM ha_decisions")) {
      const [t, p, ep, decId] = params as [string, string, number, string];
      const row = st.decisions.get(`${t}\0${p}\0${ep}\0${decId}`);
      return { rows: row ? [{ state: row.value.state }] : [], rowCount: row ? 1 : 0 };
    }
    if (
      sql.startsWith(
        "SELECT value->>'state' AS state, COALESCE(value->>'decisionClass', 'ordinary') AS decision_class FROM ha_decisions",
      )
    ) {
      const [t, p, ep, decId] = params as [string, string, number, string];
      const row = st.decisions.get(`${t}\0${p}\0${ep}\0${decId}`);
      return {
        rows: row ? [{ state: row.value.state, decision_class: row.value.decisionClass ?? "ordinary" }] : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.startsWith("SELECT decision_id,value,readers FROM ha_decisions")) {
      const [t, p, ep] = params as [string, string, number];
      const after = params.length === 5 ? String(params[3]) : null;
      const limit = Number(params.at(-1));
      const rows = [...st.decisions.values()]
        .filter(
          (d) =>
            d.tenant_id === t &&
            d.project_id === p &&
            d.policy_epoch === ep &&
            (after === null || d.decision_id > after),
        )
        .sort((a, b) => (a.decision_id < b.decision_id ? -1 : a.decision_id > b.decision_id ? 1 : 0))
        .slice(0, limit)
        .map((d) => ({ decision_id: d.decision_id, value: d.value, readers: d.readers }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("INSERT INTO ha_decisions")) {
      const [t, p, ep, readers, decId, rev, valJson, updatedAt] = params as [
        string,
        string,
        number,
        string[],
        string,
        number,
        string,
        string,
      ];
      const k = `${t}\0${p}\0${ep}\0${decId}`;
      const existing = st.decisions.get(k);
      const normalized = jsonbNormalize(JSON.parse(valJson)) as Record<string, unknown>;
      if (!existing) {
        st.decisions.set(k, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          readers: [...readers],
          decision_id: decId,
          workspace_revision: rev,
          value: normalized,
          updated_at: updatedAt,
          search_ready: false,
          review_summary: null,
          list_summary: null,
        });
        markDirty(st, t, p, ep, `decision/${decId}`);
      } else if (existing.workspace_revision < rev) {
        existing.readers = [...readers];
        existing.workspace_revision = rev;
        existing.value = normalized;
        existing.updated_at = updatedAt;
        markDirty(st, t, p, ep, `decision/${decId}`);
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE ha_decisions AS d SET search_ready=true")) {
      const [t, p, ep, updatesJson] = params as [string, string, number, string];
      const updates = JSON.parse(updatesJson) as { decision_id: string; review_summary: unknown }[];
      for (const u of updates) {
        const row = st.decisions.get(`${t}\0${p}\0${ep}\0${u.decision_id}`);
        if (row) {
          row.search_ready = true;
          row.review_summary = u.review_summary;
        }
      }
      return { rows: [], rowCount: updates.length };
    }
    if (sql.startsWith("UPDATE ha_decisions SET search_ready=")) {
      const [t, p, ep, decId, withSearch, reviewSummaryJson] = params as [
        string,
        string,
        number,
        string,
        boolean,
        string,
      ];
      const row = st.decisions.get(`${t}\0${p}\0${ep}\0${decId}`);
      if (row) {
        row.search_ready = row.search_ready || Boolean(withSearch);
        row.review_summary = JSON.parse(reviewSummaryJson);
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT value,readers FROM ha_decisions WHERE")) {
      const [t, p, ep, decId] = params as [string, string, number, string];
      const row = st.decisions.get(`${t}\0${p}\0${ep}\0${decId}`);
      return { rows: row ? [{ value: row.value, readers: row.readers }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT DISTINCT split_part(source_ref,'/',2) AS id FROM ha_relations")) {
      const [t, p, ep, relIds] = params as [string, string, number, string[]];
      const idSet = new Set(relIds);
      const ids = new Set<string>();
      for (const r of st.relations.values()) {
        if (
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          idSet.has(r.relation_id) &&
          r.source_ref.startsWith("decision/") &&
          (r.relation_type === "evidenced-by" || r.relation_type === "refuted-by")
        ) {
          ids.add(r.source_ref.split("/")[1]!);
        }
      }
      return { rows: [...ids].map((id) => ({ id })), rowCount: ids.size };
    }
    if (
      sql.startsWith(
        "SELECT value FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_type IN",
      )
    ) {
      const [t, p, ep, root, prefix, bound] = params as [string, string, number, string, string, string];
      const rows = [...st.relations.values()]
        .filter(
          (r) =>
            r.tenant_id === t &&
            r.project_id === p &&
            r.policy_epoch === ep &&
            (r.relation_type === "evidenced-by" || r.relation_type === "refuted-by") &&
            (r.source_ref === root || (r.source_ref >= prefix && r.source_ref < bound)),
        )
        .sort((a, b) => (a.relation_id < b.relation_id ? -1 : a.relation_id > b.relation_id ? 1 : 0))
        .map((r) => ({ value: r.value }));
      return { rows, rowCount: rows.length };
    }
    if (
      sql.startsWith(
        "SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model IN ('document','document-history')",
      )
    ) {
      const [t, p, ep, docPath] = params as [string, string, number, string];
      const rows = [...st.projectionValues.values()]
        .filter(
          (r) =>
            r.tenant_id === t &&
            r.project_id === p &&
            r.policy_epoch === ep &&
            (r.model === "document" || r.model === "document-history") &&
            r.owner_id === "" &&
            r.entity_id === docPath,
        )
        .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
        .slice(0, 1)
        .map((r) => ({ value: r.value }));
      return { rows, rowCount: rows.length };
    }
    if (
      sql.startsWith(
        "SELECT blob.sha256,blob.size,blob.body,blob.storage_backend,head.repo_id,head.readers AS head_readers,blob.readers AS blob_readers FROM ha_document_heads",
      )
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("SELECT term,term_key,MIN(term_slot)::text AS term_slot FROM ha_search_terms")) {
      const [t, p, ep] = params as [string, string, number];
      const rows = [...st.searchTerms.entries()].filter(([k]) => k.startsWith(scopeKey(t, p, ep))).map(([, v]) => v);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("SELECT term_key,term,term_slot::text") || sql.includes("FROM ha_search_terms WHERE")) {
      const [t, p, ep] = params as [string, string, number];
      const rows = [...st.searchTerms.entries()].filter(([k]) => k.startsWith(scopeKey(t, p, ep))).map(([, v]) => v);
      return { rows, rowCount: rows.length };
    }

    // Relations
    if (sql.startsWith("SELECT value FROM ha_relations")) {
      const [t, p, ep, relId] = params as [string, string, number, string];
      const row = st.relations.get(`${t}\0${p}\0${ep}\0${relId}`);
      return { rows: row ? [{ value: row.value }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO ha_relations")) {
      const [t, p, ep, readers, relId, src, tgt, type, state, rev, valJson, updatedAt, freshness, curTgtVerJson] =
        params as [
          string,
          string,
          number,
          string[],
          string,
          string,
          string,
          string,
          string,
          number,
          string,
          string,
          string | null,
          string | null,
        ];
      const k = `${t}\0${p}\0${ep}\0${relId}`;
      const existing = st.relations.get(k);
      const normalized = jsonbNormalize(JSON.parse(valJson)) as Record<string, unknown>;
      const curVer = curTgtVerJson === null ? null : JSON.parse(curTgtVerJson);
      if (!existing) {
        st.relations.set(k, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          readers: [...readers],
          relation_id: relId,
          source_ref: src,
          target_ref: tgt,
          relation_type: type,
          relation_state: state,
          workspace_revision: rev,
          value: normalized,
          updated_at: updatedAt,
          freshness,
          current_target_version: curVer,
        });
        markDirty(st, t, p, ep, `relation/${relId}`);
        if (type === "executes") markDirty(st, t, p, ep, src);
      } else if (existing.workspace_revision < rev) {
        existing.readers = [...readers];
        existing.source_ref = src;
        existing.target_ref = tgt;
        existing.relation_type = type;
        existing.relation_state = state;
        existing.workspace_revision = rev;
        existing.value = normalized;
        existing.updated_at = updatedAt;
        existing.freshness = freshness;
        existing.current_target_version = curVer;
        markDirty(st, t, p, ep, `relation/${relId}`);
        if (type === "executes") markDirty(st, t, p, ep, src);
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE ha_relations SET value=jsonb_set(value, '{sourceObservedVersion}'")) {
      const [sourceRev, t, p, ep, relId] = params as [number, string, string, number, string];
      const row = st.relations.get(`${t}\0${p}\0${ep}\0${relId}`);
      if (row) {
        const cur =
          typeof row.value.sourceObservedVersion === "number"
            ? row.value.sourceObservedVersion
            : Number(row.value.sourceObservedVersion ?? 0);
        const nextVer = Math.max(Number.isFinite(cur) ? cur : 0, Number(sourceRev));
        if (cur !== nextVer) {
          row.value = jsonbNormalize({
            ...row.value,
            sourceObservedVersion: nextVer,
          }) as Record<string, unknown>;
          markDirty(st, t, p, ep, `relation/${relId}`);
          if (row.relation_type === "executes") markDirty(st, t, p, ep, row.source_ref);
        }
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (
      sql.startsWith(
        "SELECT 1 FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND target_ref=$4 AND relation_type='supersedes-fact'",
      )
    ) {
      const [t, p, ep, targetRef] = params as [string, string, number, string];
      const hit = [...st.relations.values()].some(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.target_ref === targetRef &&
          r.relation_type === "supersedes-fact" &&
          r.relation_state === "active",
      );
      return { rows: hit ? [{ "?column?": 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.startsWith("SELECT relation_id,source_ref,target_ref,relation_type,relation_state FROM ha_relations")) {
      const [t, p, ep, ref, prefix, bound] = params as [string, string, number, string, string, string];
      const matchRef = (candidate: string) => candidate === ref || (candidate >= prefix && candidate < bound);
      const rows = [...st.relations.values()]
        .filter(
          (r) =>
            r.tenant_id === t &&
            r.project_id === p &&
            r.policy_epoch === ep &&
            (matchRef(r.source_ref) || matchRef(r.target_ref)),
        )
        .map((r) => ({
          relation_id: r.relation_id,
          source_ref: r.source_ref,
          target_ref: r.target_ref,
          relation_type: r.relation_type,
          relation_state: r.relation_state,
        }));
      return { rows, rowCount: rows.length };
    }
    if (
      sql.startsWith(
        "SELECT source_ref,target_ref FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_id=ANY",
      )
    ) {
      const [t, p, ep, relIds] = params as [string, string, number, string[]];
      const idSet = new Set(relIds);
      const rows = [...st.relations.values()]
        .filter((r) => r.tenant_id === t && r.project_id === p && r.policy_epoch === ep && idSet.has(r.relation_id))
        .map((r) => ({ source_ref: r.source_ref, target_ref: r.target_ref }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("d(ref,lo,hi,rid) CROSS JOIN LATERAL")) {
      const [t, p, ep, refs, sourceAnchoredTypes, lo, hi, ids] = params as [
        string,
        string,
        number,
        string[],
        string[],
        string[],
        string[],
        (string | null)[],
      ];
      const srcTypes = new Set(sourceAnchoredTypes);
      const seen = new Map<string, InMemoryRelationRow>();
      for (const r of st.relations.values()) {
        if (r.tenant_id !== t || r.project_id !== p || r.policy_epoch !== ep) continue;
        for (const [i, d] of refs.entries()) {
          const hit =
            r.target_ref === d ||
            (r.target_ref >= lo[i]! && r.target_ref < hi[i]!) ||
            (srcTypes.has(r.relation_type) &&
              (r.source_ref === d || (r.source_ref >= lo[i]! && r.source_ref < hi[i]!))) ||
            r.relation_id === ids[i];
          if (hit) seen.set(r.relation_id, r);
        }
      }
      const rows = [...seen.values()]
        .sort((a, b) => (a.relation_id < b.relation_id ? -1 : a.relation_id > b.relation_id ? 1 : 0))
        .map((r) => ({
          relation_id: r.relation_id,
          source_ref: r.source_ref,
          target_ref: r.target_ref,
          relation_type: r.relation_type,
          target_observed_version: r.value.targetObservedVersion ?? null,
          freshness: r.freshness,
          current_target_version: r.current_target_version,
        }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("UPDATE ha_relations AS r SET freshness =")) {
      const [t, p, ep, changedJson] = params as [string, string, number, string];
      const changed = JSON.parse(changedJson) as {
        relation_id: string;
        freshness: string | null;
        current_target_version: unknown;
      }[];
      for (const item of changed) {
        const row = st.relations.get(`${t}\0${p}\0${ep}\0${item.relation_id}`);
        if (row) {
          row.freshness = item.freshness;
          row.current_target_version = item.current_target_version;
        }
      }
      return { rows: [], rowCount: changed.length };
    }

    // Witness queries across tables
    if (sql.includes("AS entity_id, workspace_revision::text") && sql.includes("= ANY($4::text[])")) {
      const [t, p, ep, ids, readers] = params as [string, string, number, string[], string[]];
      const idSet = new Set(ids);
      const rows: Record<string, unknown>[] = [];
      if (sql.includes("FROM ha_facts")) {
        for (const f of st.facts.values()) {
          if (
            f.tenant_id === t &&
            f.project_id === p &&
            f.policy_epoch === ep &&
            idSet.has(f.fact_id) &&
            readersOverlap(f.readers, readers)
          )
            rows.push({ entity_id: f.fact_id, workspace_revision: String(f.workspace_revision) });
        }
      } else if (sql.includes("FROM ha_decisions")) {
        for (const d of st.decisions.values()) {
          if (
            d.tenant_id === t &&
            d.project_id === p &&
            d.policy_epoch === ep &&
            idSet.has(d.decision_id) &&
            readersOverlap(d.readers, readers)
          )
            rows.push({
              entity_id: d.decision_id,
              workspace_revision: String(d.workspace_revision),
              state: d.value.state,
            });
        }
      } else if (sql.includes("FROM ha_task_snapshots")) {
        for (const s of st.taskSnapshots.values()) {
          if (
            s.tenant_id === t &&
            s.project_id === p &&
            s.policy_epoch === ep &&
            idSet.has(s.task_id) &&
            readersOverlap(s.readers, readers)
          )
            rows.push({ entity_id: s.task_id, workspace_revision: String(s.workspace_revision) });
        }
      } else if (sql.includes("FROM ha_relations")) {
        for (const r of st.relations.values()) {
          if (
            r.tenant_id === t &&
            r.project_id === p &&
            r.policy_epoch === ep &&
            idSet.has(r.relation_id) &&
            readersOverlap(r.readers, readers)
          )
            rows.push({ entity_id: r.relation_id, workspace_revision: String(r.workspace_revision) });
        }
      }
      return { rows, rowCount: rows.length };
    }

    const queryModelResult = handleInMemoryQueryModels(st, sql, params, markDirty);
    if (queryModelResult) return queryModelResult;

    throw new Error(`Unhandled in-memory PG SQL: ${sql}`);
  };

  const client = {
    query,
    release: () => undefined,
    on: (() => client) as unknown as EventEmitter["on"],
    removeListener: (() => client) as unknown as EventEmitter["removeListener"],
  } as unknown as PoolClient;
  setClientDialectCapabilities(client, STANDARD_POSTGRES_DIALECT_CAPABILITIES);

  const pool = {
    connect: async () => client,
  } as unknown as Pool;

  return {
    pool,
    client,
    get state() {
      return activeState;
    },
    reset() {
      activeState = createEmptyState();
      txSnapshot = null;
      txXact = 1;
    },
  };
}
