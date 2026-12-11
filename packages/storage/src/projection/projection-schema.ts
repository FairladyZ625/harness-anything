// Version 20 indexes task_relation by task_id and keys decision_fts rows by the decision rowid,
// so a Task or Decision event no longer scans those tables. A mismatch discards and replays the
// rebuildable cache. Version 23 adds pinned_entities, which the replay fills from historical task pins.
// Version 24 replays Settings snapshots into the symmetric roles matrix.
// Version 25 rebuilds Schedule run views without retired assignment authority evidence.
// Version 26 retains canonical retired People audit documents in replica manifests without restoring authority.
// Version 27 replays entity owned documents and retirements into the canonical document read model.
// Version 28 stores each relation_edge's own updated_at instead of joining event_index for it, so the
// same relation page query runs unchanged on an edge replica that carries no event rows.
// Version 29 derives Squad runs only from canonical events and removes local readiness.
// Version 30 materializes bounded event summaries and same-revision witnesses for shared repository reads.
// Version 31 adds event list descriptors without copying canonical payloads.
// Version 32 indexes all retained CI generations and v4 for the unified observation reader.
// Version 33 replays Agent retirement reason, time, and successor into canonical entity views.
// Version 34 removes retired Schedule instance/model pins when replaying historical definitions.
// Version 35 records the shared replica change sequence in each projection transaction.
// Version 36 materializes decision legacy numbers for indexed list pagination.
// Version 37 materializes localeCompare-compatible decision ids for indexed list pagination.
// Version 38 stores reviewer-qualified historical cut-review keys in the runtime dispatch index,
// drops the retired code/doc witness field from persisted task snapshots, and replays task snapshots
// and preset-snapshot profiles without the retired code/doc closeout override key.
//
// Version 38's cleaner only reaches caches a *replay* rewrites, so a cache written before it keeps
// its retired-key rows. That is repaired at the read boundary (`withoutRetiredSnapshotFields`), not
// by a schema bump: forcing those caches through a full replay is not survivable at canonical scale.
// Measured on a real 3.3 GB cache on 2026-10-25 — 216–340 s of replay with a 107 s no-progress gap,
// against a 30 s attach ready-watchdog — while stripping the retired key in place takes 0.75 s and
// serving the scrubbed rows through a read-boundary strip takes 37 ms. A version bump here would
// therefore turn "some rows are hidden" into "the repository cannot attach".
// Version 39 fills Decision list columns from the previous SQLite projection in place.
// Version 40 strips inline document bodies from `document` and `document_history` in place,
// storing canonical metadata + `blobSha256` and hydrating body bytes on demand from CAS.
// Version 41 scalarizes `event_index` query/index fields in place, removes duplicate `event_json`
// storage and `json_extract(event_json, ...)` expression indexes, and hydrates full events on demand
// from `ledger.sqlite` by revision.
// Version 42 installs in-place expression indexes for hot task metadata filters (`workKind`,
// `riskTier`, `urgency`) and `entity_projection` execution ordering (`iteration`, `claimedAt`)
// without full event replay (dec_25C40712521008951E7EBDF56B/CH2).
export const taskProjectionSchemaVersion = 42;
