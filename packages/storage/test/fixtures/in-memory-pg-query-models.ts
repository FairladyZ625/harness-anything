import {
  jsonbNormalize,
  readersOverlap,
  scopeKey,
  type InMemoryPgState,
  type InMemoryProjectionValueRow,
} from "./in-memory-pg-state.ts";

export type InMemoryQueryResult = { rows: Record<string, unknown>[]; rowCount: number };

/** Execute read-model, projection-value, search-term, artifact, and entity-declaration SQL against in-memory PG state. */
export function handleInMemoryQueryModels(
  st: InMemoryPgState,
  sql: string,
  params: unknown[],
  markDirty: (st: InMemoryPgState, tenantId: string, projectId: string, policyEpoch: number, ref: string) => void,
): InMemoryQueryResult | null {
  // Projection values (unbuffered & buffer flushes & queries)
  if (sql.startsWith("SELECT DISTINCT ON (entity_id) entity_id, value FROM ha_projection_values")) {
    const [t, p, ep, model, ids, readers] = params as [string, string, number, string, string[], string[]];
    const idSet = new Set(ids);
    const bestByEntity = new Map<string, InMemoryProjectionValueRow>();
    for (const r of st.projectionValues.values()) {
      if (
        r.tenant_id !== t ||
        r.project_id !== p ||
        r.policy_epoch !== ep ||
        r.model !== model ||
        !idSet.has(r.entity_id) ||
        !readersOverlap(r.readers, readers)
      )
        continue;
      const prev = bestByEntity.get(r.entity_id);
      if (!prev || r.owner_id > prev.owner_id) bestByEntity.set(r.entity_id, r);
    }
    const rows = [...bestByEntity.values()]
      .sort((a, b) => (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0))
      .map((r) => ({ entity_id: r.entity_id, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (
    sql.startsWith("SELECT entity_id, readers, workspace_revision::text, document_metadata FROM ha_projection_values")
  ) {
    const [t, p, ep, model, arg5, arg6] = params as [string, string, number, string, string, string?];
    const rows = [...st.projectionValues.values()]
      .filter((r) => {
        if (r.tenant_id !== t || r.project_id !== p || r.policy_epoch !== ep || r.model !== model || r.owner_id !== "")
          return false;
        if (arg6 !== undefined) return r.entity_id >= arg5 && r.entity_id < arg6;
        return r.entity_id === arg5;
      })
      .sort((a, b) => (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0))
      .map((r) => ({
        entity_id: r.entity_id,
        readers: [...r.readers],
        workspace_revision: String(r.workspace_revision),
        document_metadata: r.document_metadata,
      }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT model, owner_id, value FROM ha_projection_values")) {
    const [t, p, ep, owners, queryReaders] = params as [string, string, number, string[], string[]];
    const ownerSet = new Set(owners);
    const rows = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          (r.model === "entity:execution" || r.model === "entity:review") &&
          ownerSet.has(r.owner_id) &&
          readersOverlap(r.readers, queryReaders),
      )
      .map((r) => ({ model: r.model, owner_id: r.owner_id, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT owner_id, entity_id, value FROM ha_projection_values")) {
    const [t, p, ep, model, owners, queryReaders] = params as [string, string, number, string, string[], string[]];
    const ownerSet = new Set(owners);
    const rows = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.model === model &&
          ownerSet.has(r.owner_id) &&
          readersOverlap(r.readers, queryReaders),
      )
      .map((r) => ({ owner_id: r.owner_id, entity_id: r.entity_id, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT owner_id, entity_id FROM ha_projection_values")) {
    const [t, p, ep, model, owners] = params as [string, string, number, string, string[]];
    const ownerSet = new Set(owners);
    const rows = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.model === model &&
          ownerSet.has(r.owner_id),
      )
      .map((r) => ({ owner_id: r.owner_id, entity_id: r.entity_id }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT entity_id, owner_id, value FROM ha_projection_values")) {
    const [t, p, ep, model, entityIds, queryReaders] = params as [string, string, number, string, string[], string[]];
    const idSet = new Set(entityIds);
    const rows = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.model === model &&
          idSet.has(r.entity_id) &&
          readersOverlap(r.readers, queryReaders),
      )
      .map((r) => ({ entity_id: r.entity_id, owner_id: r.owner_id, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT 1 FROM ha_projection_values WHERE") && sql.includes("read_index_version")) {
    return { rows: [], rowCount: 0 };
  }
  if (
    sql.startsWith("INSERT INTO ha_projection_values") &&
    !sql.includes(",NULL::text)") &&
    !sql.includes(",''::text,$")
  ) {
    const [t, p, ep, readers, model, entityId, ownerId, rev, val, docMeta] = params as [
      string,
      string,
      number,
      string[],
      string,
      string,
      string,
      number,
      string,
      string | null,
    ];
    const k = `${t}\0${p}\0${ep}\0${model}\0${ownerId}\0${entityId}`;
    const existing = st.projectionValues.get(k);
    if (!existing) {
      st.projectionValues.set(k, {
        tenant_id: t,
        project_id: p,
        policy_epoch: ep,
        readers: [...readers],
        model,
        entity_id: entityId,
        owner_id: ownerId,
        workspace_revision: rev,
        value: val,
        document_metadata: docMeta,
      });
    } else if (existing.workspace_revision <= rev) {
      existing.readers = [...readers];
      existing.workspace_revision = rev;
      existing.value = val;
      existing.document_metadata = docMeta;
    }
    return { rows: [], rowCount: 1 };
  }
  if (sql.startsWith("INSERT INTO ha_projection_values") && sql.includes(",NULL::text)")) {
    const [t, p, ep] = params as [string, string, number];
    for (let i = 3; i < params.length; i += 6) {
      const readers = params[i] as string[];
      const model = params[i + 1] as string;
      const entityId = params[i + 2] as string;
      const ownerId = params[i + 3] as string;
      const rev = params[i + 4] as number;
      const val = params[i + 5] as string;
      const k = `${t}\0${p}\0${ep}\0${model}\0${ownerId}\0${entityId}`;
      const existing = st.projectionValues.get(k);
      if (!existing || existing.workspace_revision <= rev) {
        st.projectionValues.set(k, {
          tenant_id: t,
          project_id: p,
          policy_epoch: ep,
          readers: [...readers],
          model,
          entity_id: entityId,
          owner_id: ownerId,
          workspace_revision: rev,
          value: val,
          document_metadata: null,
        });
      }
    }
    return { rows: [], rowCount: (params.length - 3) / 6 };
  }
  if (sql.startsWith("INSERT INTO ha_projection_values") && sql.includes(",''::text,$")) {
    const [t, p, ep] = params as [string, string, number];
    for (let i = 3; i < params.length; i += 6) {
      const readers = params[i] as string[];
      const model = params[i + 1] as string;
      const entityId = params[i + 2] as string;
      const rev = params[i + 3] as number;
      const val = params[i + 4] as string;
      const docMeta = params[i + 5] as string;
      st.projectionValues.set(`${t}\0${p}\0${ep}\0${model}\0\0${entityId}`, {
        tenant_id: t,
        project_id: p,
        policy_epoch: ep,
        readers: [...readers],
        model,
        entity_id: entityId,
        owner_id: "",
        workspace_revision: rev,
        value: val,
        document_metadata: docMeta,
      });
    }
    return { rows: [], rowCount: (params.length - 3) / 6 };
  }
  if (sql.startsWith("UPDATE ha_projection_values SET workspace_revision=")) {
    if (params.length === 6) {
      const [t, p, ep, low, high, rev] = params as [string, string, number, string, string, number];
      for (const r of st.projectionValues.values()) {
        if (
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.model === "document" &&
          r.owner_id === "" &&
          r.entity_id >= low &&
          r.entity_id < high &&
          r.workspace_revision < rev
        ) {
          r.workspace_revision = rev;
        }
      }
    } else {
      const [t, p, ep, exact, rev] = params as [string, string, number, string, number];
      const r = st.projectionValues.get(`${t}\0${p}\0${ep}\0document\0\0${exact}`);
      if (r && r.workspace_revision < rev) r.workspace_revision = rev;
    }
    return { rows: [], rowCount: 0 };
  }
  if (
    sql.startsWith(
      "SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND entity_id=$5 AND ($6::text IS NULL OR owner_id=$6)",
    )
  ) {
    const [t, p, ep, model, entityId, ownerId, readers] = params as [
      string,
      string,
      number,
      string,
      string,
      string | null,
      string[],
    ];
    const matches = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.model === model &&
          r.entity_id === entityId &&
          (ownerId === null || r.owner_id === ownerId) &&
          readersOverlap(r.readers, readers),
      )
      .sort((a, b) => (a.owner_id > b.owner_id ? -1 : a.owner_id < b.owner_id ? 1 : 0));
    return { rows: matches[0] ? [{ value: matches[0].value }] : [], rowCount: matches[0] ? 1 : 0 };
  }
  if (
    sql.startsWith(
      "SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='lease-interval'",
    )
  ) {
    const [t, p, ep, ownerId, executionId, readers] = params as [string, string, number, string, string, string[]];
    const rows = [...st.projectionValues.values()]
      .filter((r) => {
        if (
          r.tenant_id !== t ||
          r.project_id !== p ||
          r.policy_epoch !== ep ||
          r.model !== "lease-interval" ||
          r.owner_id !== ownerId
        )
          return false;
        if (!readersOverlap(r.readers, readers)) return false;
        const v = JSON.parse(r.value) as { executionId?: string; releasedRevision?: number | null };
        return v.executionId === executionId && v.releasedRevision === null;
      })
      .map((r) => ({ value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (
    sql.startsWith(
      "SELECT entity_id FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND owner_id = ANY($5::text[])",
    )
  ) {
    const [t, p, ep, model, owners] = params as [string, string, number, string, string[]];
    const ownerSet = new Set(owners);
    const rows = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          r.model === model &&
          ownerSet.has(r.owner_id),
      )
      .sort((a, b) => (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0))
      .map((r) => ({ entity_id: r.entity_id }));
    return { rows, rowCount: rows.length };
  }
  if (
    sql.startsWith(
      "SELECT 1 FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='materialization-hold'",
    )
  ) {
    const [t, p, ep, ownerId] = params as [string, string, number, string];
    const hit = [...st.projectionValues.values()].some(
      (r) =>
        r.tenant_id === t &&
        r.project_id === p &&
        r.policy_epoch === ep &&
        r.model === "materialization-hold" &&
        r.owner_id === ownerId,
    );
    return { rows: hit ? [{ "?column?": 1 }] : [], rowCount: hit ? 1 : 0 };
  }
  if (sql.startsWith("SELECT entity_id,value FROM ha_projection_values WHERE tenant_id=$1")) {
    const [t, p, ep] = params as [string, string, number];
    const model = sql.includes("'document-history'") ? "document-history" : "document";
    const rows = [...st.projectionValues.values()]
      .filter((r) => {
        if (r.tenant_id !== t || r.project_id !== p || r.policy_epoch !== ep || r.model !== model || r.owner_id !== "")
          return false;
        if (params.length === 5) return r.entity_id >= String(params[3]) && r.entity_id < String(params[4]);
        return r.entity_id === String(params[3]);
      })
      .map((r) => ({ entity_id: r.entity_id, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT entity_id,model,value FROM ha_projection_values")) {
    const [t, p, ep, paths] = params as [string, string, number, string[]];
    const pathSet = new Set(paths);
    const rows = [...st.projectionValues.values()]
      .filter(
        (r) =>
          r.tenant_id === t &&
          r.project_id === p &&
          r.policy_epoch === ep &&
          (r.model === "document" || r.model === "document-history") &&
          r.owner_id === "" &&
          pathSet.has(r.entity_id),
      )
      .map((r) => ({ entity_id: r.entity_id, model: r.model, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT entity_id, value FROM ha_projection_values") && sql.includes("execution_id=$5")) {
    const [t, p, ep, ownerId, execId, readers] = params as [string, string, number, string, string, string[]];
    const rows = [...st.projectionValues.values()]
      .filter((r) => {
        if (
          r.tenant_id !== t ||
          r.project_id !== p ||
          r.policy_epoch !== ep ||
          r.model !== "lease-interval" ||
          r.owner_id !== ownerId
        )
          return false;
        if (!readersOverlap(r.readers, readers)) return false;
        const v = JSON.parse(r.value) as { executionId?: string; releasedRevision?: number | null };
        return v.executionId === execId && v.releasedRevision === null;
      })
      .map((r) => ({ entity_id: r.entity_id, value: r.value }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT entity_id, readers, workspace_revision::text, value FROM ha_projection_values")) {
    const [t, p, ep, model, prefix, bound] = params as [string, string, number, string, string, string?];
    const rows = [...st.projectionValues.values()]
      .filter((r) => {
        if (r.tenant_id !== t || r.project_id !== p || r.policy_epoch !== ep || r.model !== model || r.owner_id !== "")
          return false;
        if (bound !== undefined) return r.entity_id >= prefix && r.entity_id < bound;
        return r.entity_id === prefix;
      })
      .map((r) => ({
        entity_id: r.entity_id,
        readers: r.readers,
        workspace_revision: String(r.workspace_revision),
        value: r.value,
      }));
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT readers, workspace_revision::text, value FROM ha_projection_values")) {
    const [t, p, ep, model, entityId] = params as [string, string, number, string, string];
    const row = st.projectionValues.get(`${t}\0${p}\0${ep}\0${model}\0\0${entityId}`);
    return {
      rows: row ? [{ readers: row.readers, workspace_revision: String(row.workspace_revision), value: row.value }] : [],
      rowCount: row ? 1 : 0,
    };
  }

  // Miscellaneous materialize initialization/terminal/summary/artifact queries
  if (sql.startsWith("SELECT 'fact/'||fact_id AS ref FROM ha_facts")) {
    const [t, p, ep] = params as [string, string, number];
    const refs: { ref: string }[] = [];
    for (const f of st.facts.values())
      if (f.tenant_id === t && f.project_id === p && f.policy_epoch === ep) refs.push({ ref: `fact/${f.fact_id}` });
    for (const d of st.decisions.values())
      if (d.tenant_id === t && d.project_id === p && d.policy_epoch === ep)
        refs.push({ ref: `decision/${d.decision_id}` });
    if (sql.includes("ha_task_snapshots")) {
      for (const s of st.taskSnapshots.values())
        if (s.tenant_id === t && s.project_id === p && s.policy_epoch === ep) refs.push({ ref: `task/${s.task_id}` });
    }
    return { rows: refs, rowCount: refs.length };
  }
  if (sql.startsWith("SELECT f.fact_id,f.workspace_revision,f.readers FROM ha_facts AS f")) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("SELECT ha_read_index_ready(")) {
    return { rows: [{ ready: true }], rowCount: 1 };
  }
  if (sql.startsWith("SELECT term,term_key,term_slot::text AS term_slot FROM ha_search_terms")) {
    const [t, p, ep] = params as [string, string, number];
    const rows = [...st.searchTerms.entries()].filter(([k]) => k.startsWith(scopeKey(t, p, ep))).map(([, v]) => v);
    return { rows, rowCount: rows.length };
  }
  if (sql.startsWith("SELECT head.path,blob.sha256,blob.size")) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("SELECT requested.root,edge.value") || sql.startsWith("SELECT edge.root,edge.value")) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("INSERT INTO ha_search_terms")) {
    const [t, p, ep] = params as [string, string, number];
    const termKeys = Array.isArray(params[3])
      ? (params[3] as string[])
      : (JSON.parse(params[3] as string) as { k: string; t: string }[]).map((x) => x.k);
    const terms = Array.isArray(params[4])
      ? (params[4] as string[])
      : (JSON.parse(params[3] as string) as { k: string; t: string }[]).map((x) => x.t);
    const inserted: Record<string, unknown>[] = [];
    for (let i = 0; i < terms.length; i += 1) {
      const k = `${scopeKey(t, p, ep)}\0${terms[i]}`;
      let row = st.searchTerms.get(k);
      if (!row) {
        row = { term: terms[i]!, term_key: termKeys[i]!, term_slot: String(st.nextTermSlot++) };
        st.searchTerms.set(k, row);
      }
      inserted.push(row);
    }
    return { rows: inserted, rowCount: inserted.length };
  }
  if (sql.startsWith("INSERT INTO ha_decision_positions")) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("INSERT INTO ha_artifact_documents")) {
    const [t, p, ep, rowsJson] = params as [string, string, number, string];
    const rows = JSON.parse(rowsJson) as {
      all_readers: boolean;
      reader: string;
      path: string;
      kind: string;
    }[];
    for (const r of rows) {
      const tag = r.all_readers ? "all" : r.reader;
      st.artifactDocuments.set(`${scopeKey(t, p, ep)}\0${tag}\0${r.path}`, {
        all_readers: r.all_readers,
        reader: r.reader,
        kind: r.kind,
        path: r.path,
      });
    }
    return { rows: [], rowCount: rows.length };
  }
  if (sql.startsWith("INSERT INTO ha_artifact_counts")) {
    const [t, p, ep, payloadJson] = params as [string, string, number, string];
    const changes = JSON.parse(payloadJson) as {
      all_readers: boolean;
      reader: string;
      kind: string;
      delta: number;
    }[];
    for (const ch of changes) {
      const k = `${scopeKey(t, p, ep)}\0${ch.all_readers ? "1" : "0"}\0${ch.reader}\0${ch.kind}`;
      const prev = st.artifactCounts.get(k) ?? 0;
      st.artifactCounts.set(k, prev + Math.max(ch.delta, 0));
    }
    return { rows: [], rowCount: changes.length };
  }
  if (sql.startsWith("UPDATE ha_artifact_counts c SET total = GREATEST")) {
    const [t, p, ep, payloadJson] = params as [string, string, number, string];
    const changes = JSON.parse(payloadJson) as {
      all_readers: boolean;
      reader: string;
      kind: string;
      delta: number;
    }[];
    for (const ch of changes) {
      if (ch.delta < 0) {
        const k = `${scopeKey(t, p, ep)}\0${ch.all_readers ? "1" : "0"}\0${ch.reader}\0${ch.kind}`;
        if (st.artifactCounts.has(k)) {
          st.artifactCounts.set(k, Math.max((st.artifactCounts.get(k) ?? 0) + ch.delta, 0));
        }
      }
    }
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("INSERT INTO ha_event_summary_state")) {
    const [t, p, ep] = params as [string, string, number];
    st.eventSummaryState.set(scopeKey(t, p, ep), true);
    return { rows: [], rowCount: 1 };
  }
  if (sql.startsWith("SELECT state FROM ha_entity_declaration_heads")) {
    const [t, p, ep, kind, id] = params as [string, string, number, string, string];
    const row = st.entityDeclarationHeads.get(`${t}\0${p}\0${ep}\0${kind}\0${id}`);
    return { rows: row ? [{ state: row.state }] : [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith("INSERT INTO ha_entity_declaration_heads")) {
    const [t, p, ep, kind, id, stateJson, live, rev, readers] = params as [
      string,
      string,
      number,
      string,
      string,
      string,
      boolean,
      number,
      string[],
    ];
    st.entityDeclarationHeads.set(`${t}\0${p}\0${ep}\0${kind}\0${id}`, {
      tenant_id: t,
      project_id: p,
      policy_epoch: ep,
      entity_kind: kind,
      entity_id: id,
      state: stateJson,
      live,
      workspace_revision: rev,
      readers: [...readers],
    });
    return { rows: [], rowCount: 1 };
  }
  if (sql.startsWith("INSERT INTO ha_agents") || sql.startsWith("INSERT INTO ha_squads")) {
    const isAgent = sql.startsWith("INSERT INTO ha_agents");
    const [t, p, ep, readers, id, rev, declJson, docPath, docSha, updatedAt] = params as [
      string,
      string,
      number,
      string[],
      string,
      number,
      string,
      string | null,
      string | null,
      string,
    ];
    const target = isAgent ? st.agents : st.squads;
    const k = `${t}\0${p}\0${ep}\0${id}`;
    const existing = target.get(k) as { workspace_revision: number } | undefined;
    if (!existing || existing.workspace_revision < rev) {
      target.set(k, {
        tenant_id: t,
        project_id: p,
        policy_epoch: ep,
        readers: [...readers],
        id,
        workspace_revision: rev,
        declaration: jsonbNormalize(JSON.parse(declJson)),
        document_path: docPath,
        document_sha256: docSha,
        updated_at: updatedAt,
      });
      markDirty(st, t, p, ep, `${isAgent ? "agent" : "squad"}/${id}`);
    }
    return { rows: [], rowCount: 1 };
  }

  if (
    sql.startsWith("INSERT INTO ha_kb_documents") ||
    sql.startsWith("DELETE FROM ha_kb_links") ||
    sql.startsWith("INSERT INTO ha_kb_links") ||
    sql.startsWith("DELETE FROM ha_kb_search_terms") ||
    sql.startsWith("INSERT INTO ha_kb_search_terms")
  ) {
    return { rows: [], rowCount: 1 };
  }

  return null;
}
