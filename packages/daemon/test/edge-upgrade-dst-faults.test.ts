// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import type { TaskCreatedEvent } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  activateEmptyCanonicalGeneration,
  createPreUpgradeLedgerSnapshot,
  makeTaskEventStore,
  makeTaskProjection,
  openSqliteEventStore,
  restorePreUpgradeLedgerSnapshot,
  sqliteLedgerPath,
  sqliteProjectionPath,
  UpgradeSnapshotError,
  verifyPostUpgradeLedgerContinuity,
  verifyPreUpgradeLedgerSnapshot,
} from "@harness-anything/storage";
import { taskProjectionSchemaVersion } from "@harness-anything/storage/projection";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

/** Deterministic Mulberry32 PRNG for reproducible DST fault-injection schedules (dec_DD7DA3AA02A0E81DC41183154E CH3). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTaskEvent(revision: number, seed: number): TaskCreatedEvent {
  const actor = { principal: { personId: "person_dst" }, executor: null } as const;
  return {
    schema: "task-event/v1",
    eventId: `event_dst_${seed}_${String(revision).padStart(4, "0")}`,
    workspaceRevision: revision,
    opId: `op_dst_${seed}_${String(revision).padStart(4, "0")}`,
    taskId: `task_dst_${seed}_${String(revision).padStart(4, "0")}`,
    type: "task_created",
    actor,
    source: "local",
    occurredAt: `2026-12-09T01:${String(Math.floor(revision / 60) % 60).padStart(2, "0")}:${String(revision % 60).padStart(2, "0")}.000Z`,
    payload: {
      task: {
        schema: "task/v2",
        taskId: `task_dst_${seed}_${String(revision).padStart(4, "0")}`,
        title: `DST seed=${seed} rev=${revision}`,
        taskClass: "standard",
        status: "planned",
        graph: REPLAY_TASK_GRAPH,
        currentNode: "implementation",
        iteration: 0,
        createdBy: actor,
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
      },
    },
  };
}

function readCut(rootDir: string, repoId: string): { readonly revision: number; readonly headDigest: string } {
  const db = new DatabaseSync(sqliteLedgerPath(rootDir, 3), { readOnly: true });
  try {
    const revision = Number(
      (db.prepare("SELECT revision FROM ledger_meta WHERE singleton=1").get() as { readonly revision: number })
        .revision,
    );
    const row =
      revision === 0
        ? undefined
        : (db.prepare("SELECT revision, op_id, digest FROM event WHERE revision=?").get(revision) as {
            readonly revision: number;
            readonly op_id: string;
            readonly digest: string;
          });
    const cut = canonicalLedgerCut(
      repoId,
      row
        ? {
            revision: Number(row.revision),
            opId: String(row.op_id),
            eventDigest: String(row.digest) as `sha256:${string}`,
          }
        : null,
    );
    return { revision: cut.revision, headDigest: cut.headDigest };
  } finally {
    db.close();
  }
}

const FIXED_DST_SEEDS = [20261209, 1000001, 424242] as const;

for (const seed of FIXED_DST_SEEDS) {
  test(`DST fixed-seed=${seed}: upgrade drain, SIGKILL staging, disk-full, post-upgrade corruption, and v(N+1)->vN rollback preserve zero data loss`, async (t) => {
    const rand = mulberry32(seed);
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-upgrade-dst-${seed}-`));
    t.after(() => removeTempRepository(rootDir));
    const repoId = `dst-repo-${seed}`;

    mkdirSync(path.join(rootDir, "harness", "drafts"), { recursive: true });
    mkdirSync(path.join(rootDir, ".worktrees", "task_dst_wip"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: rootDir });
    writeFileSync(
      path.join(rootDir, "harness", "harness.yaml"),
      `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );
    const draftPath = path.join(rootDir, "harness", "drafts", "unsynced.md");
    const draftBytes = `DST unsynced draft seed=${seed}\n`;
    writeFileSync(draftPath, draftBytes, "utf8");
    const wtPath = path.join(rootDir, ".worktrees", "task_dst_wip", "note.txt");
    const wtBytes = `worktree wip seed=${seed}\n`;
    writeFileSync(wtPath, wtBytes, "utf8");

    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });

    const committedCuts = new Map<number, string>();
    let nextRevision = 1;
    let snapshotCounter = 0;

    const appendBatch = (count: number): void => {
      const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
      try {
        for (let i = 0; i < count; i += 1) {
          const ev = makeTaskEvent(nextRevision, seed),
            json = serializePersistedCanonicalEvent(ev);
          store.appendCommand({
            fence: { repoId, holder: "dst-writer", epoch: 1 },
            intent: { opId: ev.opId, intentDigest: `sha256:${sha256Text(json)}`, summary: ev.type },
            events: [ev],
          });
          const cut = readCut(rootDir, repoId);
          committedCuts.set(cut.revision, cut.headDigest);
          nextRevision += 1;
        }
      } finally {
        store.close();
      }
    };

    const assertInvariants = async (stepLabel: string): Promise<void> => {
      // 1. Unsynced local assets are 100% byte-identical.
      assert.equal(readFileSync(draftPath, "utf8"), draftBytes, `${stepLabel}: unsynced draft mutated`);
      assert.equal(readFileSync(wtPath, "utf8"), wtBytes, `${stepLabel}: worktree file mutated`);

      // 2. L1 revision never regresses and every committed prefix cut matches byte-for-byte.
      const currentCut = readCut(rootDir, repoId);
      assert.equal(currentCut.revision, nextRevision - 1, `${stepLabel}: L1 revision lost events`);
      if (currentCut.revision > 0) {
        const expectedDigest = committedCuts.get(currentCut.revision);
        assert.equal(currentCut.headDigest, expectedDigest, `${stepLabel}: L1 headDigest diverged`);
      }

      // 3. vN binary opens ledger & projection without ProjectionSchemaMismatchError and catches up 100%.
      const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
      try {
        assert.equal(store.revision(), nextRevision - 1);
      } finally {
        store.close();
      }
      const eventStore = makeTaskEventStore({ repoId, rootDir, mutable: false });
      const projection = makeTaskProjection({ rootDir, eventStore });
      try {
        const caught = projection.catchUp?.();
        assert.equal(caught?.watermark, nextRevision - 1, `${stepLabel}: projection watermark lag`);
      } finally {
        projection.close();
        await eventStore.drain();
      }
    };

    // Seed initial history + vN projection.
    appendBatch(3);
    await assertInvariants("init");

    const vNPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion);
    const vNextPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion + 1);
    const snapshotRoot = path.join(rootDir, ".harness", "upgrade-snapshots");

    for (let step = 0; step < 18; step += 1) {
      const roll = rand();
      const snapDir = path.join(snapshotRoot, `upgrade-snapshot-${seed}-${++snapshotCounter}`);

      if (roll < 0.25) {
        // Fault 1: FM-4 disk full before streaming fallback -> Fail-Closed.
        await assert.rejects(
          () =>
            createPreUpgradeLedgerSnapshot({
              rootInput: rootDir,
              repoId,
              snapshotDir: snapDir,
              attemptCowClone: async () => null,
              availableDiskBytes: () => 256,
              minimumDiskReserveBytes: 64 * 1024,
            }),
          (error: unknown) =>
            error instanceof UpgradeSnapshotError && error.code === "edge_upgrade_insufficient_disk_space",
        );
        assert.equal(existsSync(snapDir), false);
      } else if (roll < 0.45) {
        // Fault 2: FM-2 SIGKILL mid-snapshot staging -> partial staging removed, L1 intact.
        let stagedPath = "";
        await assert.rejects(
          () =>
            createPreUpgradeLedgerSnapshot({
              rootInput: rootDir,
              repoId,
              snapshotDir: snapDir,
              minimumDiskReserveBytes: 1024,
              onStageBeforePublish: (dir) => {
                stagedPath = dir;
                throw new Error("DST injected SIGKILL mid-snapshot");
              },
            }),
          /DST injected SIGKILL/u,
        );
        assert.equal(existsSync(stagedPath), false);
        assert.equal(existsSync(snapDir), false);
      } else if (roll < 0.72) {
        // Fault 3: FM-3 upgrade -> v(N+1) writes events + creates v(N+1) projection -> rollback to vN.
        const manifest = await createPreUpgradeLedgerSnapshot({
          rootInput: rootDir,
          repoId,
          snapshotDir: snapDir,
          minimumDiskReserveBytes: 1024,
        });
        verifyPreUpgradeLedgerSnapshot(snapDir);
        const added = 1 + Math.floor(rand() * 3);
        appendBatch(added);
        copyFileSync(vNPath, vNextPath);
        const vNextDb = new DatabaseSync(vNextPath);
        try {
          vNextDb
            .prepare("UPDATE projection_meta SET schema_version=?, watermark=?, scanned_revision=? WHERE singleton=1")
            .run(taskProjectionSchemaVersion + 1, nextRevision - 1, nextRevision - 1);
        } finally {
          vNextDb.close();
        }
        const postVerdict = verifyPostUpgradeLedgerContinuity({
          rootInput: rootDir,
          repoId,
          preUpgradeCut: manifest.ledgerCut,
        });
        assert.equal(postVerdict.ok, true);
      } else {
        // Fault 4: Post-upgrade ledger corruption -> detect via continuity check -> auto-restore snapshot.
        const manifest = await createPreUpgradeLedgerSnapshot({
          rootInput: rootDir,
          repoId,
          snapshotDir: snapDir,
          minimumDiskReserveBytes: 1024,
        });
        writeFileSync(sqliteLedgerPath(rootDir, 3), `corrupted-step-${step}\n`, "utf8");
        const postVerdict = verifyPostUpgradeLedgerContinuity({
          rootInput: rootDir,
          repoId,
          preUpgradeCut: manifest.ledgerCut,
        });
        assert.equal(postVerdict.ok, false);
        await restorePreUpgradeLedgerSnapshot({ snapshotDir: snapDir, rootInput: rootDir });
      }

      if (rand() < 0.5) appendBatch(1);
      await assertInvariants(`seed=${seed} step=${step}`);
    }
  });
}

interface TlaModelState {
  readonly l1Rev: number;
  readonly walUnflushed: number;
  readonly binaryVer: 1 | 2;
  readonly projSchemaOnDisk: 1 | 2;
  readonly projRev1: number;
  readonly projRev2: number;
  readonly snapshotRev: number;
  readonly snapshotStale: boolean;
  readonly mountBlocked: boolean;
  readonly lostData: boolean;
}

function exploreUpgradeProtocolModel(config: {
  readonly maxRev: number;
  readonly requireDrainBeforeSnapshot: boolean;
  readonly versionedProjection: boolean;
}): {
  readonly visitedStates: number;
  readonly violation: {
    readonly invariant: string;
    readonly trace: readonly string[];
    readonly state: TlaModelState;
  } | null;
} {
  const init: TlaModelState = {
    l1Rev: 0,
    walUnflushed: 0,
    binaryVer: 1,
    projSchemaOnDisk: 1,
    projRev1: 0,
    projRev2: 0,
    snapshotRev: -1,
    snapshotStale: false,
    mountBlocked: false,
    lostData: false,
  };
  const keyOf = (s: TlaModelState): string =>
    `${s.l1Rev}:${s.walUnflushed}:${s.binaryVer}:${s.projSchemaOnDisk}:${s.projRev1}:${s.projRev2}:${s.snapshotRev}:${s.snapshotStale ? 1 : 0}:${s.mountBlocked ? 1 : 0}:${s.lostData ? 1 : 0}`;
  const seen = new Set<string>([keyOf(init)]);
  const queue: { readonly state: TlaModelState; readonly trace: readonly string[] }[] = [
    { state: init, trace: ["Init"] },
  ];

  const nextTransitions = (s: TlaModelState): readonly { readonly action: string; readonly next: TlaModelState }[] => {
    const out: { readonly action: string; readonly next: TlaModelState }[] = [];
    if (!s.mountBlocked && s.l1Rev + s.walUnflushed < config.maxRev) {
      out.push({ action: "EnqueueWrite", next: { ...s, walUnflushed: s.walUnflushed + 1 } });
    }
    if (s.walUnflushed > 0) {
      out.push({ action: "DrainAndCheckpoint", next: { ...s, l1Rev: s.l1Rev + s.walUnflushed, walUnflushed: 0 } });
    }
    if (!s.mountBlocked && (!config.requireDrainBeforeSnapshot || s.walUnflushed === 0)) {
      out.push({
        action: "TakeSnapshot",
        next: { ...s, snapshotRev: s.l1Rev, snapshotStale: s.walUnflushed > 0 },
      });
    }
    if (!s.mountBlocked && s.binaryVer === 1 && s.snapshotRev >= 0) {
      out.push({
        action: "UpgradeBinary",
        next: {
          ...s,
          binaryVer: 2,
          projSchemaOnDisk: config.versionedProjection ? s.projSchemaOnDisk : 2,
          projRev2: s.l1Rev,
        },
      });
    }
    if (s.binaryVer === 2) {
      out.push({
        action: "RollbackBinary",
        next: {
          ...s,
          binaryVer: 1,
          mountBlocked: config.versionedProjection ? false : s.projSchemaOnDisk > 1,
        },
      });
    }
    if (!s.mountBlocked) {
      if (s.binaryVer === 1 && s.projRev1 < s.l1Rev) {
        out.push({ action: "CatchUpProjection", next: { ...s, projRev1: s.l1Rev } });
      } else if (s.binaryVer === 2 && s.projRev2 < s.l1Rev) {
        out.push({ action: "CatchUpProjection", next: { ...s, projRev2: s.l1Rev } });
      }
    }
    if (s.snapshotRev >= 0) {
      out.push({
        action: "RestoreSnapshotOnFailure",
        next: s.snapshotStale ? { ...s, lostData: true, walUnflushed: 0, l1Rev: s.snapshotRev } : s,
      });
    }
    return out;
  };

  while (queue.length > 0) {
    const current = queue.shift()!;
    const s = current.state;
    if (s.mountBlocked)
      return {
        visitedStates: seen.size,
        violation: { invariant: "NoRollbackLockout", trace: current.trace, state: s },
      };
    if (s.lostData)
      return { visitedStates: seen.size, violation: { invariant: "NoDataLoss", trace: current.trace, state: s } };
    if (s.projRev1 > s.l1Rev || s.projRev2 > s.l1Rev)
      return {
        visitedStates: seen.size,
        violation: { invariant: "ProjectionNeverExceedsLedger", trace: current.trace, state: s },
      };
    for (const { action, next } of nextTransitions(s)) {
      const k = keyOf(next);
      if (seen.has(k)) continue;
      seen.add(k);
      queue.push({ state: next, trace: [...current.trace, action] });
    }
  }
  return { visitedStates: seen.size, violation: null };
}

test("TLA+ VersionedProjectionUpgrade protocol model: safe cfg has 0 violations, counterexample configs violate NoDataLoss & NoRollbackLockout", () => {
  const safe = exploreUpgradeProtocolModel({
    maxRev: 3,
    requireDrainBeforeSnapshot: true,
    versionedProjection: true,
  });
  assert.equal(
    safe.violation,
    null,
    `safe protocol must satisfy all invariants; got ${JSON.stringify(safe.violation)}`,
  );
  assert.ok(safe.visitedStates > 20, `expected non-trivial state space, visited ${safe.visitedStates}`);

  const noDrainCounterexample = exploreUpgradeProtocolModel({
    maxRev: 3,
    requireDrainBeforeSnapshot: false,
    versionedProjection: true,
  });
  assert.equal(noDrainCounterexample.violation?.invariant, "NoDataLoss");
  assert.ok(noDrainCounterexample.violation?.trace.includes("TakeSnapshot"));
  assert.ok(noDrainCounterexample.violation?.trace.includes("RestoreSnapshotOnFailure"));

  const unversionedCounterexample = exploreUpgradeProtocolModel({
    maxRev: 3,
    requireDrainBeforeSnapshot: true,
    versionedProjection: false,
  });
  assert.equal(unversionedCounterexample.violation?.invariant, "NoRollbackLockout");
  assert.ok(unversionedCounterexample.violation?.trace.includes("UpgradeBinary"));
  assert.ok(unversionedCounterexample.violation?.trace.includes("RollbackBinary"));
});
