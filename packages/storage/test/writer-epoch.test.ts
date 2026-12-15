// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  advancePersistentWriterEpochFloor,
  assertWriterEpochFenceDescriptor,
  closeWriterEpochFenceDescriptor,
  openPersistentWriterEpoch,
  withFollowerEpochFenceDescriptor,
  withWriterEpochFenceDescriptor,
} from "../src/writer-epoch.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// dec_04A9211B073F29F0FC1E1CA573 CH2 / F2: each mutation lane excludes takeover,
// while only the append lane reserves the canonical epoch database's writer lock.
test("follower publication leaves canonical append writable and both lanes fence stale owners", (t) => {
  const stateRoot = mkdtempSync(path.join(tmpdir(), "ha-epoch-lanes-")),
    repoId = "lane-probe";
  const first = openPersistentWriterEpoch({ stateRoot, holderId: "first" }),
    second = openPersistentWriterEpoch({ stateRoot, holderId: "second" }),
    lease = first.acquire(repoId);
  t.after(() => {
    first.close();
    second.close();
    removeTempRepository(stateRoot);
  });
  first.withFollowerFence(repoId, lease.epoch, lease.holderId, () => {
    second.withAppendFence(repoId, lease.epoch, lease.holderId, () => assert.deepEqual(second.current(repoId), lease));
    const follower = new DatabaseSync(path.join(stateRoot, "writer-epochs", `${repoId}.follower.sqlite`));
    try {
      assert.throws(() => follower.exec("BEGIN IMMEDIATE"), /database is locked/u);
    } finally {
      follower.close();
    }
  });
  const next = second.acquire(repoId);
  assert.ok(next.epoch > lease.epoch);
  for (const fence of [first.withAppendFence, first.withFollowerFence])
    assert.throws(() => fence(repoId, lease.epoch, lease.holderId, () => assert.fail("stale mutation")), {
      code: "writer_epoch_stale",
    });
  second.retireCurrent(repoId);
  for (const fence of [second.withAppendFence, second.withFollowerFence])
    assert.throws(() => fence(repoId, next.epoch, next.holderId, () => assert.fail("retired mutation")), {
      code: "writer_epoch_stale",
    });
  assert.equal(second.highWatermark(repoId), next.epoch);
  second.close();
  const restarted = openPersistentWriterEpoch({ stateRoot, holderId: "restart" });
  try {
    assert.ok(restarted.acquire(repoId).epoch > next.epoch);
  } finally {
    restarted.close();
  }
});

test("temporary repository cleanup releases cached writer epoch descriptors by state root", (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-epoch-cleanup-")),
    stateRoot = path.join(rootDir, "user", "fleet"),
    otherRoot = mkdtempSync(path.join(tmpdir(), "ha-epoch-other-")),
    otherStateRoot = path.join(otherRoot, "user", "fleet"),
    repoId = "cleanup-probe",
    otherRepoId = "other-probe",
    authority = openPersistentWriterEpoch({ stateRoot, holderId: "fixture" }),
    lease = authority.acquire(repoId),
    otherAuthority = openPersistentWriterEpoch({ stateRoot: otherStateRoot, holderId: "other-fixture" }),
    otherLease = otherAuthority.acquire(otherRepoId),
    descriptor = {
      schema: "harness-writer-epoch-fence/v1" as const,
      stateRoot,
      repoId,
      holderId: lease.holderId,
      epoch: lease.epoch,
    },
    otherDescriptor = {
      schema: "harness-writer-epoch-fence/v1" as const,
      stateRoot: otherStateRoot,
      repoId: otherRepoId,
      holderId: otherLease.holderId,
      epoch: otherLease.epoch,
    };
  t.after(() => {
    removeTempRepository(rootDir);
    otherAuthority.close();
    removeTempRepository(otherRoot);
  });
  authority.close();
  otherAuthority.close();
  withWriterEpochFenceDescriptor(descriptor, () => undefined);
  withFollowerEpochFenceDescriptor(descriptor, () => undefined);
  withWriterEpochFenceDescriptor(otherDescriptor, () => undefined);

  closeWriterEpochFenceDescriptor(descriptor);
  removeTempRepository(rootDir);
  assert.doesNotThrow(() => withWriterEpochFenceDescriptor(otherDescriptor, () => undefined));
  removeTempRepository(otherRoot);

  assert.equal(existsSync(rootDir), false);
  assert.equal(existsSync(otherRoot), false);
});

test("SQLite writer epochs preserve continuityFloorEpoch across pre-upgrade and same-center restarts and advance it on retire, switchover, or higher ledger epoch", (t) => {
  const stateRoot = mkdtempSync(path.join(tmpdir(), "ha-epoch-continuity-")),
    repoId = "continuity-probe",
    dbDir = path.join(stateRoot, "writer-epochs"),
    dbPath = path.join(dbDir, `${repoId}.sqlite`);
  t.after(() => {
    closeWriterEpochFenceDescriptor({ stateRoot, repoId });
    removeTempRepository(stateRoot);
  });

  // Seed a pre-upgrade SQLite database (no continuity_floor_epoch column) at epoch 96.
  mkdirSync(dbDir, { recursive: true });
  const preUpgrade = new DatabaseSync(dbPath);
  try {
    preUpgrade.exec(`
      DROP TABLE IF EXISTS writer_epochs;
      DROP TABLE IF EXISTS writer_epoch_history;
      CREATE TABLE writer_epoch_history (
        repo_id TEXT NOT NULL,
        epoch INTEGER NOT NULL CHECK(epoch > 0),
        PRIMARY KEY(repo_id, epoch)
      ) STRICT;
      CREATE TABLE writer_epochs (
        repo_id TEXT PRIMARY KEY,
        holder_id TEXT NOT NULL CHECK(length(holder_id) > 0),
        epoch INTEGER NOT NULL CHECK(epoch > 0),
        version INTEGER NOT NULL CHECK(version > 0),
        issued_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO writer_epoch_history(repo_id, epoch) VALUES ('continuity-probe', 96);
      INSERT INTO writer_epochs(repo_id, holder_id, epoch, version, issued_at)
        VALUES ('continuity-probe', 'pre-upgrade-center', 96, 96, '2026-12-15T10:00:00.000Z');
    `);
  } finally {
    preUpgrade.close();
  }

  // First same-center restart after upgrade: 96 -> 97, continuityFloorEpoch = 1 (in-flight epoch 96 survives).
  const first = openPersistentWriterEpoch({ stateRoot, holderId: "center-97" });
  const lease97 = first.acquire(repoId, 96);
  assert.equal(lease97.epoch, 97);
  assert.equal(lease97.continuityFloorEpoch, 1);
  assert.deepEqual(first.current(repoId), lease97);

  // Descriptor validation accepts valid continuityFloorEpoch and rejects <=0, non-integer, or > epoch.
  assert.doesNotThrow(() =>
    assertWriterEpochFenceDescriptor({
      schema: "harness-writer-epoch-fence/v1",
      stateRoot,
      repoId,
      epoch: lease97.epoch,
      holderId: lease97.holderId,
      continuityFloorEpoch: 1,
    }),
  );
  assert.doesNotThrow(() =>
    assertWriterEpochFenceDescriptor({
      schema: "harness-writer-epoch-fence/v1",
      stateRoot,
      repoId,
      epoch: lease97.epoch,
      holderId: lease97.holderId,
      continuityFloorEpoch: lease97.epoch,
    }),
  );
  for (const badFloor of [0, -1, 1.5, Number.NaN, lease97.epoch + 1]) {
    assert.throws(
      () =>
        assertWriterEpochFenceDescriptor({
          schema: "harness-writer-epoch-fence/v1",
          stateRoot,
          repoId,
          epoch: lease97.epoch,
          holderId: lease97.holderId,
          continuityFloorEpoch: badFloor,
        }),
      { code: "writer_epoch_invalid" },
    );
  }
  first.close();

  // Second same-center restart: 97 -> 98, continuityFloorEpoch remains 1.
  const second = openPersistentWriterEpoch({ stateRoot, holderId: "center-98" });
  const lease98 = second.acquire(repoId, 97);
  assert.equal(lease98.epoch, 98);
  assert.equal(lease98.continuityFloorEpoch, 1);

  // After retireCurrent (demotion/purge), next acquire advances continuityFloorEpoch to new epoch (99).
  second.retireCurrent(repoId);
  assert.equal(second.current(repoId), null);
  const lease99 = second.acquire(repoId, 98);
  assert.equal(lease99.epoch, 99);
  assert.equal(lease99.continuityFloorEpoch, 99);
  second.close();

  // Another same-center restart preserves floor 99 (99 -> 100, floor stays 99).
  const third = openPersistentWriterEpoch({ stateRoot, holderId: "center-100" });
  const lease100 = third.acquire(repoId, 99);
  assert.equal(lease100.epoch, 100);
  assert.equal(lease100.continuityFloorEpoch, 99);
  third.close();

  // Center switchover floor advance (advancePersistentWriterEpochFloor) advances continuityFloorEpoch to next epoch.
  advancePersistentWriterEpochFloor({ stateRoot, repoId, minimumEpoch: 105 });
  const fourth = openPersistentWriterEpoch({ stateRoot, holderId: "center-106" });
  const lease106 = fourth.acquire(repoId, 100);
  assert.equal(lease106.epoch, 106);
  assert.equal(lease106.continuityFloorEpoch, 106);

  // Higher observedLedgerEpoch (> existing.epoch) advances continuityFloorEpoch to next epoch.
  const lease121 = fourth.acquire(repoId, 120);
  assert.equal(lease121.epoch, 121);
  assert.equal(lease121.continuityFloorEpoch, 121);
  fourth.close();
});
