# Persisted format migrations

A persisted format change ships an attach migration registration and frozen historical sample tests in the same change. The daemon applies each registered step before opening the projection; positive matches retain an event-stream marker, while scan completion is recorded in local SQLite metadata. Runtime readers normalize only the named historical fields owned by a registered step.

Attach scan progress is stored in the local SQLite `attach_migration_scan_meta` table, not the event stream or replicated history; missing or ahead-of-head watermarks are discarded and safely rescanned from revision zero.

An attach step can only fix a _canonical event_: it normalizes the named historical field during
projection replay, which is why every entry below names a field of an accepted event. Node-local
files are outside that mechanism — they are written under `layout.localRoot` (`.harness` unless
`harness.yaml` declares another directory) and never enter the event stream, so registering a step
for them would record a migration event that no reader consumes. The rule for local layout is
therefore: derive every path from `layout.localRoot` and let the layout resolver be the single
place that decides where local state lives. Relocating `layout.localRoot` is a _location_ change,
not a _format_ change, and it needs no attach step.

| Persisted data                                                                     | Conversion boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generation 1/2 ledger, historical task snapshots                                   | Retired (`dec_7AA16C3758FA4E0C4C177CEBBA/CH1`). Generation 3 is the only supported online SQLite ledger generation; legacy Gen1/Gen2 repositories must be converted offline using an archive git tag before attaching.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Repository vertical declaration or installed vertical resource                     | `ha migrate completion --source <file> --mode dry-run`, then `--mode convert --destination <new-file>`. Review the candidate; repository declarations require acceptance through `ha doc sync --submit --path harness/vertical.json` and a reopen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Installed preset object and active pin                                             | Stored under `<localRoot>/presets/` (`presetUserRoot`): read the digest from `presets/active/<id>.json`, then `ha migrate completion --source <presets/preset-objects/digest> --mode dry-run` and `--mode convert --destination <new-directory>`. Review the candidate and run `ha --root <repository> preset install --source <candidate-directory>`. The center repository writer queues installation and moves the pin; the original object remains untouched. **A `layout.localRoot` rename needs no attach step** for the same reason as local settings: the install root is derived from the layout, so the relative layout is preserved. Pins left under the old root stop resolving, and `ha doctor health`'s `local-root-residue` check reports `presets` as derived (purge list) — install again from the preserved object or move the directory, then delete the stale one.                                                        |
| Authored settings, historical settings events, and accepted vertical declarations  | The daemon attach path records retired CI settings, review finding thresholds, hosted completion-source steps, and the retired code/doc closeout default and override before opening reads. Each retired field owns its own step name (`settings.ci`, `settings.review.thresholds`, `settings.closeout.codeDoc`, `vertical.completion.sources`, `vertical.completion.closeoutCodeDoc`): a ledger that already applied a parent step skips that name wholesale, so folding a later field into it would never run. Historical event snapshots are normalized during projection replay; authored `harness.yaml` reads and the next settings write remove only registered retired fields while preserving its original blob and unrelated settings. Accepted vertical declaration blobs remain immutable and their parsed values are normalized at the declaration read boundary.                                                                 |
| Retired `code_doc_reconciled` / `code_doc_repointed` task events                   | Read-only history. Current admission rejects the types; replay applies their pinned task/execution carriers and no witness state. Their persisted `documentClaims` also named `<package>/code-doc-anchors.json`, and cold rebuild compares those claims to `lifecycleDocumentPaths` verbatim, so replay reproduces the retired three-path list instead of failing the ledger. No migration is required: the envelope stays byte-identical and every reader that consumes witnesses is gone.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Authored agent declarations with retired `runtime_type` / top-level `model` fields | `ha migrate agent-declaration --source <file-or-agents-directory> --mode dry-run`, then `--mode convert --destination <new-path>`. Conversion preserves the source; declarations naming runtime kinds or models without an enabled instance on this node still convert and the receipt reports the exact install-time issue. Reinstall each reviewed agent with `ha agent install --source harness/agents/<id>.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Local settings                                                                     | Stored at `<localRoot>/settings.local.json` (`layout.settingsLocalPath`). A format change is still converted explicitly by the file's owner, with no generic conversion or automatic defaults. **Relocating `layout.localRoot` is not a format change and needs no attach step:** the file keeps its relative path under the new root. A repository that renames its local root while a populated `settings.local.json` sits under the old one keeps reading defaults, because no reader consults the old root — `ha doctor health` reports the stranded file as `local-root-residue` with `fail`, naming it, instead of silently reverting locale and GUI deadlines. Move it into the active local root, then delete the stale copy.                                                                                                                                                                                                         |
| Daemon writer-epoch authority                                                      | After stopping daemons that use the user root, run `ha migrate writer-epoch`. The command copies each repository's maximum epoch from the old `writer-epochs.sqlite` current/history rows into `writer-epochs/<repoId>.sqlite`; the floor includes current lease version to preserve version-based idempotency keys. It records `PRAGMA user_version=1` only after all repo floors are imported. Daemon attach refuses a repo whose floor is unreadable or has not been imported, with a repo-scoped recovery instruction. This preserves the fence floor for `remote-edge`, whose local ledger floor is zero.                                                                                                                                                                                                                                                                                                                                |
| PostgreSQL event-ledger and projection DDL (`ha_runtime` least-privilege center)   | Before switching traffic during a blue-green upgrade, run `ha migrate pg --check --url <schema-owner-url>` (or `--url-env` / `--url-stdin`) from the new release tree (`dist` or source) to inspect missing tables, columns, `NOT VALID` / unvalidated constraints, RLS policies, and `ha_runtime` DML grants. Apply online-safe autocommit DDL (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`, `ADD CONSTRAINT ... NOT VALID` + `VALIDATE CONSTRAINT`) and runtime grants idempotently via `ha migrate pg --url <schema-owner-url>` as `ha_schema_owner` or database admin. Runtime role `ha_runtime` remains strictly DML-only (`pg_migration_role_forbidden` if used for migration) and fails fast on attach with `pg_schema_migration_required` (`causeClass: infrastructure`) if required DDL has not been applied.                                                                                                                          |
| Squad run identity on historical runtime events                                    | The attach path registers `squad-run.subject` for the retired flat `taskId` / `executionId` on Squad runtime events. Replay normalizes it in memory, so stored bytes stay unchanged, and replay projections derive summary identity and Task / Execution / Schedule / occurrence entity refs from `subject`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Historical task-review runtime dispatch keys                                       | The daemon attach registry records `runtime.reviewDispatchKey` once for a reviewer dispatch with the legacy `task-review:<task>:<execution>:<iteration>:<submission-digest>[:attemptN][:fallback:N]` shape. Projection replay inserts `:reviewer:<agentId>` after the digest and keeps any attempt or fallback suffix. Event/op, dispatch, and runtime-session identities are unchanged; the conversion no longer matches once qualified, and the attach marker prevents a second migration event. A projection schema bump rebuilds existing caches from retained event history.                                                                                                                                                                                                                                                                                                                                                             |
| Optional `Submission/v1.riskTierAssessment` on task submissions                    | New submission cuts freeze the submit-time assessment. Historical submission payloads remain byte-for-byte unchanged and are not backfilled: `submissionDigest` hashes the complete cut, so adding an assessment would change an accepted cut's identity. Same-cut retries preserve the legacy shape and digest; a changed or new cut is assessed and frozen normally. This additive field needs no attach conversion because the field is optional and historical submissions remain valid.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Historical `TaskRiskTierAssessmentV1.guiAcceptanceRequired`                        | This key exists only in historical cuts and is never written again. No deletion date is set because historical cuts are immutable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Repository `task-risk-manifest.json.lowGuiAcceptance`                              | Remove `lowGuiAcceptance` from each authored manifest; the current `task-risk-manifest/v1` shape accepts only `schema` and `scripts`. No attach migration or automatic file rewrite is provided: this repository configuration key is retired and is never read or written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Daemon runtime-context read result                                                 | The process-boundary result is versioned as `task-runtime-context-read/v3` after adding risk-tier policy version, profile identity, and the reviewer note the worker mission names. It is not persisted data: GUI validation and fleet edge consumers accept v3 only, and contract tests reject v1/v2 or a missing field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Task creation-time mission policy                                                  | New task metadata carries optional `riskTierFlowVersion: 1`; absence preserves historical profile-based mission behavior even when an older task already has `riskTier=low`. Current task creation writes the marker, while migration/import does not backfill it. The fleet process-boundary result is `task-runtime-context-read/v3`, carrying risk tier, policy version, profile, and reviewer note; GUI validation and fleet edge accept v3 only. These fields preserve the serving cut but do not transform historical ledger bytes.                                                                                                                                                                                                                                                                                                                                                                                                     |
| PostgreSQL generation-5 read-index expansion                                       | Canonical event/value bytes and existing keys remain unchanged; no canonical attach conversion is registered. The schema owner installs additive DDL, backfills document metadata, projection runtime v2 and event v5 (the same event page call also fills the derived fleet event-summary header) in separately committed <=64-row batches, verifies each scope/repo (including zero NULL fleet summaries), then catches up declarations and switches readers. Event v5 adds `dispatch_key`, derived from the current `dispatchKey` or the pre-rename `idempotencyKey`; reviewer dispatches remain served by the normalized `runtime-dispatch-key` projection rows. External PG reader startup does not run these backfills. Follow [the existing PostgreSQL upgrade procedure](postgres-document-metadata-upgrade.md), including interruption recovery and the current/previous binary window.                                              |
| Decision list and review summaries (`projection.decision-list-summaries`)          | SQLite advances from projection schema 38 to 39. Projection open adds `decision.list_options_json` and `decision.review_summary_json`, fills existing rows, and records v39 in one transaction. A failed transaction leaves the prior cache available for the next open to retry. PostgreSQL keeps generation 5 and adds `ha_decisions.list_summary` and `ha_decisions.review_summary` through idempotent DDL. Run the [Decision backfill](postgres-document-metadata-upgrade.md#decision-ordering-and-positional-search-expansion) in committed pages of at most 64 owners until `done` is true before switching readers. The registry records a read conclusion. Canonical events and content blobs remain byte-identical.                                                                                                                                                                                                                  |
| Stored relation freshness (`relation_edge` / `ha_relations`)                       | Canonical event bytes are unchanged and no attach conversion is registered. The value is derived: the kernel freshness judgment, computed at the write cut (dec_E34C4284B48AFAF152D7BF1980). SQLite projection schema 39 carries two nullable columns, a changed-endpoint table and endpoint triggers. Every writer open drains pending marks and fills unfilled rows in committed 512-row pages before it serves reads. Interruption resumes from what is still pending; a previous build that wrote in between is repaired the same way. Older builds on the same schema version ignore the freshness columns. A cold rebuild recomputes the value with the same function. PostgreSQL follows the [relation freshness expansion](postgres-document-metadata-upgrade.md#relation-freshness-expansion): run the bounded backfill pages to done before a scope serves reads; a read that meets a relation without a stored value fails closed. |
| Derived SQLite projections and replica state                                       | Rebuild from continuous accepted history using the existing generation/schema invalidation path. Preserve future-version and history-gap failures. A new durable task event type (such as `task_review_responded`) requires edge nodes to upgrade to the current `TASK_EVENT_SHAPE_COMPAT_VERSION` before the center writes that event.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

| Historical `execution_submitted` rows without delivery facts | `changedFiles` and `productionDelta` are additive Submission/v1 facts. The attach registry records a read-only conclusion and applies no event migration: old event bytes remain valid and unchanged. The single submission-facts reader keeps only unambiguous stored paths, marks incomplete legacy evidence, and reports production delta unavailable; it never re-computes a historical cut against today's main. Path-review lanes dispatch conservatively when legacy path evidence is incomplete. |
| Legacy `submitted` review-node task rows (`ha task adjudicate --forward` removal) | The manual triage surface was removed with dec_E369B8616F50A6208B293997E7 CH5. A task row frozen at `status=submitted` with `currentNode=review` and the review closeout gate still true has no write entry into review in the current version: record-review requires `in_review`, and contract migration only swaps preset/profile — it cannot lift a frozen cut's review gate. **Registered stock disposal:** forward such a row with a pre-upgrade version before upgrading; once the repository runs the new version, the only exit is supersede. No attach step is registered: historical `execution_submitted` bytes stay valid, and replay keeps the recorded `submitted` status (completion guidance names this entry). |

| Historical task review findings written before `ReviewFindingV1.category` | The `category` field is additive and historical findings remain immutable; a submission digest still pins the accepted cut. **Decision override:** `dec_830D96429017B9F037CA3BBB21` (in effect 2026-10-29) removes per-finding triage and settlement from the completion gate. No backfill or attach step is needed: findings remain report content, while the current review verdict plus owner consent is the terminal completion decision. Historical `review-disposition/v1` records, including optional `findingRuling`, remain readable and are not re-emitted. Tests: `packages/kernel/test/contracts/review-consent-historical-shape.test.ts` covers the historical consent shape. These fixture and contract tests do not prove a real-ledger cold rebuild; that requires a successful old-data-copy receipt whose `coldRebuild.watermark` equals `sourceRevision`. |

The completion converter recognizes the retired `software-coding-standard` vertical declaration and `standard` / `software-coding-standard` preset profiles. It preserves explicit completion declarations and unrelated content. Custom checker profiles require an explicit mapping and are rejected. Missing completion on an unrecognized vertical is rejected. A preset manifest does not require its own completion override.

The agent declaration converter recognizes the pre-runtimes shape (`runtime_type` string plus optional top-level `model`) and rewrites it to the current `runtimes` rows, carrying every still-supported field verbatim. It never guesses: a declaration with both shapes, a `model` without `runtime_type`, a retired `fallback` block, or any residual schema violation is rejected per file with its issues, and one bad file never aborts the batch. Runtime availability stays advisory — the declaration keeps the author's runtime kind, and the receipt reports the same install-time check (`agent_runtime_type_unavailable` / `agent_model_unavailable`) the node would raise, or `runtimeAvailability: unknown` when no instance store is readable.

Declaration conversion writes a new file and never overwrites the input or accepted history. Copy the reviewed repository candidate to `harness/vertical.json`, submit it with the command above, and reopen before continuing writes. Offline conversion never activates a pin. Concurrent edge installation requests use the same center RepoCell write queue; edges are not independent preset writers. The candidate must be accessible to the center installer. Updating a preset pin affects subsequent resolutions, not frozen task snapshots. A repository whose historical ledger cannot open must use the ledger conversion path; an online document append is not evidence of historical replay.

Historical samples live in `packages/preset/fixtures/completion-migration/`. Guidance tests and isolated integration tests cover the old decoder failure, explicit CLI migration, active catalog/resolution, preserved source bytes, idempotence, rejected unknown formats, and repository acceptance/reopen. They run through the existing tier manifest; no additional CI gate or compatibility reader is introduced.

## Terminal document working-set projection

The attach registry records `projection.terminal-materialization` as a read conclusion. Accepted
Fact, Decision, Task and Relation events and their content blobs are unchanged; no event migration
or new conversion command is needed. The current SQLite projection schema is 39. PostgreSQL keeps its
existing projection generation. The additive `document_history` and relation-hold indexes separate
retained content from the current working set. Node policy filters only the node-local materialized worktree and
never appends a document retirement to shared history.

Stop older writers before opening the repository with the new build. The existing projection-open
path classifies current rows once (`terminal-materialization-v1` in SQLite and
`materialization-index/v1` in PostgreSQL). Older archive handlers deleted the Fact descriptor,
so classification alone is insufficient: the history step also finds archived Facts missing from
both document indexes, seeks their indexed archive events, and restores the exact retirement
preimage descriptor and original blob. Legacy imports and generic document edits lack Fact entity
refs, so upgrade streams retained event declarations once in
descending revision order, stopping when all preimages match. This one-time O(history) repair does
not run reducers or buffer history; it is separate from projection-backed O(working set) cold
materialization. PostgreSQL reads at most 64 events per repair page. It handles re-archive after unarchive and keeps current
descriptors intact. SQLite records `terminal-materialization-history-v1`; PostgreSQL records
`materialization-index/history-v1`, scoped to tenant, project and policy epoch. Both backends commit
the recovered rows and completion marker in the same existing projection transaction. Interruption
rolls back that transaction; reopening retries it. Reopening a completed upgrade is an indexed marker
lookup, not an event-history replay. A missing retained descriptor/blob fails the open rather than
marking an incomplete recovery done.

The current/previous binary window applies to immutable event/blob formats: previous builds can
still read the ledger and ignore the additive derived tables. There must be one active writer;
do not alternate old and new writers against a completed working-set cache. If rollback requires
the previous writer, preserve the canonical ledger/blobs and rebuild the disposable projection
with `ha daemon projection rebuild` before returning to the new writer. A rollback that
only reads needs no conversion. New `nodeTaskMaterializationPolicy` configuration must be removed
before using a previous binary that does not recognize it.

Cold projection rebuild derives the same active/history document set directly from accepted
history, and remains the recovery route for a missing cache. This one-time projection upgrade and
explicit full rebuild are distinct from `doc materialize`: document materialization reads the
current projection working set and never scans events from revision zero. Verify a real old-data
copy by comparing every archived Fact descriptor before and after cold rebuild, including readable
content blobs; a generic Task read or a successful cold rebuild alone does not prove warm upgrade.

## SQLite empty-directory working set

SQLite's existing declaration index also gains nullable `directory_json` and an
`entity-directory-working-set/v1` watermark in the existing `attach_migration_scan_meta` table. Writer open adds missing columns and catches up in
transactions of at most 64 events; the directory rows and watermark commit together.
Reopening resumes after the last committed page, including a gap left by a previous
writer. Canonical events and blobs are unchanged. Cold document materialization reads
the partial directory index, restores declared empty directories, and retries named
retirements without deleting directories the entity never owned. This SQLite follower
repair does not change the PostgreSQL directory contract.

## Stale local-root residue has one classifier

`ha doctor health` reports `local-root-residue` when a repository renamed `layout.localRoot` and the
default `.harness` still exists. It keeps no list of its own: `derived` is exactly
`cachePurgeDerivedDirectories` (what `ha repo purge --scope cache` deletes) and `authoritative` is
exactly what `cachePurgePreservedPaths` keeps, re-anchored to the old root. An entry on neither list
— `settings.local.json`, `preset-runs/`, `operations/`, `credentials/`, `wal.bricked-*` — is
reported as `unrecognized`, is a `fail`, and carries no delete advice. Editing the purge list is the
one place that changes what this diagnostic calls disposable.

## Real old-data copy evidence in one command

The "new code starts and reads a real old copy, and a full cold rebuild succeeds" leg of a
migration review is produced by a single command, never by hand-assembled copies:

```sh
node tools/old-data-copy-evidence.mjs [--tier <golden|full>] [--source <repo-root>] [--build <worktree|sha>]
       [--out <dir>] [--keep] [--reuse-workspace <ws>] [--cold-attach] [--medium-submit]
```

Two tiers share this single gate (`dec_3375D713F1A0D4F89FF269B990` CH3, net gate count +0):

- **Tier 1 (`--tier golden`)**: deterministically generates a condensed full-morphology Gen-3 snapshot (~2,000+ events covering every registered canonical event schema, retired `ci-run-observation/v1..v4`, retired `people-event/v1`, historical retired-field normalizations, and archived Fact warm/cold parity) inside the temporary workspace and runs it through the exact same snapshot, isolated daemon attach, direct-evidence, and cold-rebuild pipeline in under 30 seconds cross-platform. Sufficient for ordinary `data-migration` PR cuts that do not modify persistent schema or migration formats.
- **Tier 2 (`--tier full`, default when omitted)**: snapshots and cold-rebuilds the live canonical ledger. Required by `ha task submit` whenever a cut modifies `taskProjectionSchemaVersion` or persistent SQLite/PostgreSQL projection, ledger, or migration format files (`FULL_OLD_DATA_COPY_PATHS` / `FULL_OLD_DATA_COPY_PATH_PREFIXES`), and run on nightly/release cuts. A `full` receipt (as well as legacy receipts without `tier`) also satisfies a `golden` requirement.

Run it from any checkout of this repository. It snapshots the live source workspace into a
system temp directory (git local clone of `harness/`, block clone of `store/generations`,
block clone of the cache databases with a forced checkpoint on the copy — a torn clone is
discarded and attach catches up from the ledger — then a read-only `VACUUM INTO` of the
ledger last, so the copied projection can never be ahead of the copied ledger), starts an
isolated daemon under a fresh user root and daemon id so the production daemon and its data
are untouched by construction, registers the copy, waits for the daemon's own
`repo_attach_completed` lifecycle record, stops the daemon, reads through the build's
production functions, cold-rebuilds the projection from zero, and prints one JSON receipt:
build commit (`loadedBuildId`), source revision, attach record and the run's full attach
history with duration, rebuild watermark and `stateDigest`, peak RSS of both the daemon and
the rebuild process, and the raw error of whichever phase failed.

The source's own `harness.yaml` decides the local root, never a `.harness` literal: the copy is
written under the relative root the copied config resolves to (`copy.localRootRelative` in the
receipt), and the live config file is copied over the clone's committed version so an
uncommitted `layout.localRoot` rename — the motivating shape — is reviewed as it actually runs.
The copy also keeps the ledger's own repository identity, read from its generation-3 activation
certificate: registering it under another id would make attach reject the copied certificate, which
is a fact about a node's registry rather than about the data. A run whose build resolves a local
root other than the one the snapshot filled, or whose attach creates the default `.harness`
directory under a renamed root, fails instead of printing a green receipt. Pass `--cold-attach` to
discard the copied projection before writer startup and force the cold path.

The receipt may only name the build that actually ran: whenever the checkout names a commit,
a daemon dist stamped with a different (older) commit is rebuilt before anything can load it,
and a daemon whose own commit stamp disagrees with its loaded dist marker is recorded as a
`build-identity` failure — a worktree carrying a stale dist after a rebase can no longer
produce evidence attributed to the new HEAD.

`--build` accepts a worktree path or any revision; a revision is checked out and built in a
temporary worktree. The command already strips dispatched `HARNESS_*` and provider
credentials from the daemon environment (local identity is the sanctioned way to attach a
temporary copy) and sets the production heap ceiling, so a dispatched worker runs it without
touching their environment. Temporary files live under the system temp directory and are
removed when the command finishes; SIGINT/SIGTERM at any stage stop the isolated daemon,
delete the whole temp copy, and exit non-zero (130/143) without printing a receipt. Pass
`--keep` to keep the copy after a normal run, and `--reuse-workspace <ws>` to run a second
build against the same copy (the negative-control shape: identical data, only the build
differs). Pass `--medium-submit` to create, start, sync, submit, and show a synthetic medium task in that temporary copy; the receipt includes the actual `submission.riskTierAssessment`, and the subsequent cold rebuild includes those synthetic events. This flag never writes to the source repository.

## Personal pins and dispatch activity

The current SQLite projection schema is 39. SQLite and PostgreSQL index dispatch pages globally
and by task through their existing index installation. Both indexes use the integer UTC
epoch milliseconds of `startedAt ?? occurredAt`, followed by dispatch ID. Window bounds,
cursor comparisons and billing use the same instant, including historical numeric offsets.
For example, `17:00:00+08:00` and `09:00:00.000Z` share a key. Fractions finer than a
millisecond are truncated. SQLite derives the key when it installs the indexes. PostgreSQL
maintains a derived bigint in its event-index trigger. Continue the existing scoped
`ha_backfill_event_read_indexes` command until it returns zero to populate the key for
historical dispatches. Dispatch pages report `projection_pending` while keys are missing.
The previous release's indexes remain for older binaries and the existing dispatch lookup paths.

The canonical stream and document bytes stay unchanged. Replay admits historical Pin/Unpin
envelopes whose principal lacks a person ID and records them as unattributed history without
changing any pin set. A migrated Task/v2 with `pinned: true` seeds the migration actor's
personal pin at the import revision, matching the original projected owner. Subsequent
personal Unpin and shared retirement events can supersede that seed. A derived partial
index isolates pinned imports from the rest of migration history. Runtime replay accepts the historical `runtime-session/<id>` source and
resolves its node from the session launch. Current event admission still requires the current
actor and source shapes. No ledger conversion or backfill is needed. Rebuilding the cache from
accepted events applies the same rules to its full history.

## Audit date-window UTC epoch indexes

Audit date-window reads (`readEventWindow`) index the integer UTC epoch millisecond instant derived
from canonical `occurred_at` via `isoOffsetTimestampMillisecondsSql` (matching `Date.parse`
millisecond truncation and accepting numeric offsets up to `±23:59`).
SQLite installs the deterministic expression index (`event_occurred_at_ms_revision`) on writable
open without altering the `event` table; read-only legacy SQLite databases evaluate the identical
SQL expression with no schema rewrite.
PostgreSQL installs a nullable scalar `occurred_at_ms bigint` column (zero table rewrite), an
`IMMUTABLE` SQL function (`ha_occurred_at_epoch_ms`), the shared `ha_event_occurred_at_ms_sync`
`BEFORE` trigger for both previous and current writers, and concurrent RLS-aligned composite indexes
(`ha_events_occurred_ms_revision` and partial `ha_events_occurred_ms_pending`) through both fresh
ledger bootstrap and `ensurePgProjectionSchema`. Existing external PostgreSQL deployments backfill
pre-upgrade rows in bounded 64-row batches via `ha_backfill_event_read_indexes` (with time-window
reads failing closed with `projection_pending` until complete, while pure revision windows stay
available). Time-window exports use the time index to select revision keys, then sort them once
and read canonical events in revision order. Multi-page exports keep the sorted keys in private,
temporary storage. Each continuation verifies the revision at its offset before reading the next
keys. If the offset is invalid, the temporary file has expired, or the request reaches another
node, the reader rebuilds the remaining keys from the requested revision bounds. Canonical `event_json`,
`occurred_at` text, and event digests remain byte-identical and require no ledger conversion.
