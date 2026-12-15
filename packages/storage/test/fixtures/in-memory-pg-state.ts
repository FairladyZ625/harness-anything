export interface InMemoryMetaRow {
  tenant_id: string;
  project_id: string;
  policy_epoch: number;
  projection_name: string;
  schema_version: number;
  watermark: number;
  source_revision: number;
  entity_declaration_watermark: number;
  state_digest: string | null;
}

export interface InMemoryTaskSnapshotRow {
  tenant_id: string;
  project_id: string;
  policy_epoch: number;
  readers: string[];
  task_id: string;
  workspace_revision: number;
  snapshot: Record<string, unknown>;
  raw_lease: Record<string, unknown> | null;
  package_path: string | null;
  generation: string;
  created_at: string | null;
  completed_at: string | null;
  updated_at: string;
  latest_submission_commit_sha?: string | null;
}

export interface InMemoryProjectionValueRow {
  tenant_id: string;
  project_id: string;
  policy_epoch: number;
  readers: string[];
  model: string;
  entity_id: string;
  owner_id: string;
  workspace_revision: number;
  value: string;
  document_metadata: string | null;
}

export interface InMemoryFactRow {
  tenant_id: string;
  project_id: string;
  policy_epoch: number;
  readers: string[];
  fact_id: string;
  workspace_revision: number;
  value: Record<string, unknown>;
  updated_at: string;
}

export interface InMemoryDecisionRow {
  tenant_id: string;
  project_id: string;
  policy_epoch: number;
  readers: string[];
  decision_id: string;
  workspace_revision: number;
  value: Record<string, unknown>;
  updated_at: string;
  search_ready: boolean;
  review_summary: unknown;
  list_summary: unknown;
}

export interface InMemoryRelationRow {
  tenant_id: string;
  project_id: string;
  policy_epoch: number;
  readers: string[];
  relation_id: string;
  source_ref: string;
  target_ref: string;
  relation_type: string;
  relation_state: string;
  workspace_revision: number;
  value: Record<string, unknown>;
  updated_at: string;
  freshness: string | null;
  current_target_version: unknown;
}

export interface InMemoryPgState {
  writerEpochs: Map<
    string,
    {
      repo_id: string;
      writer_epoch: number;
      writer_holder_id: string | null;
      writer_issued_at: string | null;
      continuity_floor_epoch: number | null;
      continuity_epoch: number | null;
      migration_control: unknown;
    }
  >;
  repoHeads: Map<
    string,
    {
      tenant_id: string;
      project_id: string;
      repo_id: string;
      revision: number;
      readers: string[];
      policy_epoch: number;
      head_op_id: string | null;
      head_event_digest: string | null;
      head_digest: string | null;
      writer_holder_id: string | null;
      writer_epoch: number;
      replication_history: string;
      migration_control: unknown;
    }
  >;
  events: Map<string, Record<string, unknown>>;
  outcomes: Map<string, Record<string, unknown>>;
  blobs: Map<
    string,
    {
      tenant_id: string;
      project_id: string;
      sha256: string;
      size: number;
      body: Buffer | null;
      readers: string[];
      policy_epoch: number;
      storage_backend?: string;
    }
  >;
  documentHeads: Map<
    string,
    {
      tenant_id: string;
      project_id: string;
      repo_id: string;
      policy_epoch: number;
      path: string;
      sha256: string | null;
      revision: number;
      readers: string[];
    }
  >;
  replicationPositions: {
    tenant_id: string;
    project_id: string;
    repo_id: string;
    sequence: number;
    revision: number;
    last_op_id: string;
    head_digest: string;
    writer_holder_id: string;
    writer_epoch: number;
    readers: string[];
    policy_epoch: number;
    history: string;
  }[];
  syncWatermarks: Map<string, { confirmed_revision: number; confirmed_sequence: number; history: string }>;
  projectionMeta: Map<string, InMemoryMetaRow>;
  taskSnapshots: Map<string, InMemoryTaskSnapshotRow>;
  facts: Map<string, InMemoryFactRow>;
  decisions: Map<string, InMemoryDecisionRow>;
  relations: Map<string, InMemoryRelationRow>;
  agents: Map<string, Record<string, unknown>>;
  squads: Map<string, Record<string, unknown>>;
  projectionValues: Map<string, InMemoryProjectionValueRow>;
  decisionReadStatus: Map<string, { scalar_pending: number | null; search_pending: number | null; generation: number }>;
  searchTerms: Map<string, { term_key: string; term: string; term_slot: string }>;
  decisionPositions: unknown[];
  artifactDocuments: Map<string, { all_readers: boolean; reader: string; kind: string; path: string }>;
  artifactCounts: Map<string, { all_readers: boolean; reader: string; kind: string; total: number }>;
  entityDeclarationHeads: Map<string, Record<string, unknown>>;
  dirtyFreshness: Map<
    string,
    { tenant_id: string; project_id: string; policy_epoch: number; ref: string; xact: number }
  >;
  eventSummaryState: Map<string, boolean>;
  nextTermSlot: number;
  currentXact: number;
}

/** Mimic PostgreSQL jsonb key sorting (UTF-8 byte length, then bytewise C collation). */
export function jsonbNormalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonbNormalize);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([left], [right]) => {
    const lb = Buffer.from(left);
    const rb = Buffer.from(right);
    return lb.byteLength - rb.byteLength || Buffer.compare(lb, rb);
  });
  return Object.fromEntries(entries.map(([k, v]) => [k, jsonbNormalize(v)]));
}

/** Create a clean, isolated in-memory PostgreSQL state store for one test case. */
export function createEmptyState(): InMemoryPgState {
  return {
    writerEpochs: new Map(),
    repoHeads: new Map(),
    events: new Map(),
    outcomes: new Map(),
    blobs: new Map(),
    documentHeads: new Map(),
    replicationPositions: [],
    syncWatermarks: new Map(),
    projectionMeta: new Map(),
    taskSnapshots: new Map(),
    facts: new Map(),
    decisions: new Map(),
    relations: new Map(),
    agents: new Map(),
    squads: new Map(),
    projectionValues: new Map(),
    decisionReadStatus: new Map(),
    searchTerms: new Map(),
    decisionPositions: [],
    artifactDocuments: new Map(),
    artifactCounts: new Map(),
    entityDeclarationHeads: new Map(),
    dirtyFreshness: new Map(),
    eventSummaryState: new Map(),
    nextTermSlot: 1,
    currentXact: 1,
  };
}

/** Clone full in-memory PostgreSQL state so transaction BEGIN/ROLLBACK restores snapshots cleanly. */
export function cloneState(src: InMemoryPgState): InMemoryPgState {
  const cloneMap = <K, V>(m: Map<K, V>): Map<K, V> => new Map(structuredClone([...m.entries()]));
  return {
    writerEpochs: cloneMap(src.writerEpochs),
    repoHeads: cloneMap(src.repoHeads),
    events: cloneMap(src.events),
    outcomes: cloneMap(src.outcomes),
    blobs: new Map([...src.blobs.entries()].map(([k, v]) => [k, { ...v, body: v.body ? Buffer.from(v.body) : null }])),
    documentHeads: cloneMap(src.documentHeads),
    replicationPositions: structuredClone(src.replicationPositions),
    syncWatermarks: cloneMap(src.syncWatermarks),
    projectionMeta: cloneMap(src.projectionMeta),
    taskSnapshots: cloneMap(src.taskSnapshots),
    facts: cloneMap(src.facts),
    decisions: cloneMap(src.decisions),
    relations: cloneMap(src.relations),
    agents: cloneMap(src.agents),
    squads: cloneMap(src.squads),
    projectionValues: cloneMap(src.projectionValues),
    decisionReadStatus: cloneMap(src.decisionReadStatus),
    searchTerms: cloneMap(src.searchTerms),
    decisionPositions: structuredClone(src.decisionPositions),
    artifactDocuments: cloneMap(src.artifactDocuments),
    artifactCounts: cloneMap(src.artifactCounts),
    entityDeclarationHeads: cloneMap(src.entityDeclarationHeads),
    dirtyFreshness: cloneMap(src.dirtyFreshness),
    eventSummaryState: cloneMap(src.eventSummaryState),
    nextTermSlot: src.nextTermSlot,
    currentXact: src.currentXact,
  };
}

/** Match PostgreSQL RLS reader overlap semantics when reader ACLs are supplied. */
export function readersOverlap(rowReaders: readonly string[], queryReaders: readonly string[] | undefined): boolean {
  if (!queryReaders || queryReaders.length === 0) return true;
  return rowReaders.some((r) => queryReaders.includes(r));
}

/** Build composite scope prefix key for tenant/project/epoch partitioning. */
export function scopeKey(tenantId: string, projectId: string, policyEpoch: number): string {
  return `${tenantId}\0${projectId}\0${policyEpoch}`;
}
