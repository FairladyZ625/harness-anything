---- MODULE VersionedProjectionUpgrade ----
EXTENDS Naturals

CONSTANTS
  MaxRev,
  RequireDrainBeforeSnapshot,
  VersionedProjection

VARIABLES
  l1Rev,              \* Authoritative L1 ledger durable revision (0..MaxRev)
  walUnflushed,       \* Acknowledged writes still in WAL / write queue (0..MaxRev)
  binaryVer,          \* Running daemon binary schema version: 1 (vN) or 2 (vN+1)
  projSchemaOnDisk,   \* When VersionedProjection=FALSE: single task.sqlite schema version (1..2)
  projRev1,           \* task.vN.sqlite watermark (0..MaxRev)
  projRev2,           \* task.v(N+1).sqlite watermark (0..MaxRev)
  snapshotRev,        \* Pre-upgrade snapshot L1 revision (-1 = none, else 0..MaxRev)
  snapshotStale,      \* TRUE iff snapshot was taken while walUnflushed > 0 (missing acknowledged writes)
  mountBlocked,       \* TRUE iff binary hit ProjectionSchemaMismatchError on mount
  lostData            \* TRUE iff snapshot/recovery dropped acknowledged writes

vars == <<l1Rev, walUnflushed, binaryVer, projSchemaOnDisk, projRev1, projRev2, snapshotRev, snapshotStale, mountBlocked, lostData>>

Init ==
  /\ l1Rev = 0
  /\ walUnflushed = 0
  /\ binaryVer = 1
  /\ projSchemaOnDisk = 1
  /\ projRev1 = 0
  /\ projRev2 = 0
  /\ snapshotRev = -1
  /\ snapshotStale = FALSE
  /\ mountBlocked = FALSE
  /\ lostData = FALSE

\* Accept a write into L1 write queue / WAL.
EnqueueWrite ==
  /\ ~mountBlocked
  /\ l1Rev + walUnflushed < MaxRev
  /\ walUnflushed' = walUnflushed + 1
  /\ UNCHANGED <<l1Rev, binaryVer, projSchemaOnDisk, projRev1, projRev2, snapshotRev, snapshotStale, mountBlocked, lostData>>

\* Drain write queue and run PRAGMA wal_checkpoint(TRUNCATE).
DrainAndCheckpoint ==
  /\ walUnflushed > 0
  /\ l1Rev' = l1Rev + walUnflushed
  /\ walUnflushed' = 0
  /\ UNCHANGED <<binaryVer, projSchemaOnDisk, projRev1, projRev2, snapshotRev, snapshotStale, mountBlocked, lostData>>

\* Pre-upgrade read-only snapshot.
\* When RequireDrainBeforeSnapshot=TRUE, requires walUnflushed = 0 so snapshot captures all acknowledged writes.
\* When RequireDrainBeforeSnapshot=FALSE, snapshot may fire with walUnflushed > 0, creating a stale snapshot cut.
TakeSnapshot ==
  /\ ~mountBlocked
  /\ (RequireDrainBeforeSnapshot => walUnflushed = 0)
  /\ snapshotRev' = l1Rev
  /\ snapshotStale' = (walUnflushed > 0)
  /\ UNCHANGED <<l1Rev, walUnflushed, binaryVer, projSchemaOnDisk, projRev1, projRev2, mountBlocked, lostData>>

\* Upgrade from vN (1) to v(N+1) (2).
\* With VersionedProjection=TRUE, v2 creates/mounts task.v2.sqlite while leaving task.v1.sqlite intact.
\* With VersionedProjection=FALSE, v2 upgrades the shared task.sqlite in place to schema 2.
UpgradeBinary ==
  /\ ~mountBlocked
  /\ binaryVer = 1
  /\ snapshotRev >= 0
  /\ binaryVer' = 2
  /\ IF VersionedProjection
       THEN /\ projSchemaOnDisk' = projSchemaOnDisk
            /\ projRev2' = l1Rev
       ELSE /\ projSchemaOnDisk' = 2
            /\ projRev2' = l1Rev
  /\ UNCHANGED <<l1Rev, walUnflushed, projRev1, snapshotRev, snapshotStale, mountBlocked, lostData>>

\* Roll back from v(N+1) (2) to vN (1).
\* With VersionedProjection=TRUE, v1 mounts its own task.v1.sqlite cleanly (mountBlocked stays FALSE).
\* With VersionedProjection=FALSE, shared task.sqlite has schema 2 > 1 -> ProjectionSchemaMismatchError lockout!
RollbackBinary ==
  /\ binaryVer = 2
  /\ binaryVer' = 1
  /\ IF VersionedProjection
       THEN mountBlocked' = FALSE
       ELSE mountBlocked' = (projSchemaOnDisk > 1)
  /\ UNCHANGED <<l1Rev, walUnflushed, projSchemaOnDisk, projRev1, projRev2, snapshotRev, snapshotStale, mountBlocked, lostData>>

\* Catch up the active binary's projection from L1 ledger.
CatchUpProjection ==
  /\ ~mountBlocked
  /\ IF binaryVer = 1
       THEN /\ projRev1 < l1Rev
            /\ projRev1' = l1Rev
            /\ UNCHANGED projRev2
       ELSE /\ projRev2 < l1Rev
            /\ projRev2' = l1Rev
            /\ UNCHANGED projRev1
  /\ UNCHANGED <<l1Rev, walUnflushed, binaryVer, projSchemaOnDisk, snapshotRev, snapshotStale, mountBlocked, lostData>>

\* Post-upgrade failure restores pre-upgrade snapshot.
\* If the snapshot was taken while walUnflushed > 0 (drain disabled), restoring it drops those acknowledged writes!
RestoreSnapshotOnFailure ==
  /\ snapshotRev >= 0
  /\ IF snapshotStale
       THEN /\ lostData' = TRUE
            /\ walUnflushed' = 0
            /\ l1Rev' = snapshotRev
       ELSE /\ lostData' = lostData
            /\ UNCHANGED <<l1Rev, walUnflushed>>
  /\ UNCHANGED <<binaryVer, projSchemaOnDisk, projRev1, projRev2, snapshotRev, snapshotStale, mountBlocked>>

Next ==
  \/ EnqueueWrite
  \/ DrainAndCheckpoint
  \/ TakeSnapshot
  \/ UpgradeBinary
  \/ RollbackBinary
  \/ CatchUpProjection
  \/ RestoreSnapshotOnFailure

Spec == Init /\ [][Next]_vars

\* Safety Invariants
NoRollbackLockout == ~mountBlocked
NoDataLoss == ~lostData
ProjectionNeverExceedsLedger == projRev1 <= l1Rev /\ projRev2 <= l1Rev

Safety == NoRollbackLockout /\ NoDataLoss /\ ProjectionNeverExceedsLedger
====
