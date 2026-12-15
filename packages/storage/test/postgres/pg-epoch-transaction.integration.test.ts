// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { withPostgresCommitGuard } from "../../src/postgres/transaction.ts";
import { pgEpochTransactions } from "../../src/postgres/pg-epoch-transaction.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

test("PG writer epoch fence resists idle_in_transaction_session_timeout without leaking session state", async () => {
  const fixture = await pgRuntimeFixture();
  const authorityRole = "ha_epoch_timeout_probe";
  let authorityPool: Pool | undefined;
  try {
    await fixture.adminPool.query(`CREATE ROLE "${authorityRole}" LOGIN NOSUPERUSER BYPASSRLS`);
    await fixture.adminPool.query(`GRANT SELECT, INSERT, UPDATE ON ha_repo_writer_epochs TO "${authorityRole}"`);
    await fixture.adminPool.query(`GRANT SELECT ON ha_repo_heads TO "${authorityRole}"`);
    await fixture.adminPool.query(`ALTER ROLE "${authorityRole}" SET idle_in_transaction_session_timeout = '50ms'`);

    authorityPool = new Pool({
      connectionString: `postgres://${authorityRole}@127.0.0.1:${fixture.port}/postgres`,
      max: 1,
    });
    const configured = (
      await authorityPool.query<{ idle_in_transaction_session_timeout: string }>(
        "SHOW idle_in_transaction_session_timeout",
      )
    ).rows[0]!.idle_in_transaction_session_timeout;
    assert.equal(configured, "50ms");

    const epochs = pgEpochTransactions(authorityPool);
    const repoId = "pg-fence-idle-timeout";
    const holderId = "center-1";
    const now = "2026-11-13T00:00:00.000Z";
    try {
      const lease = await epochs.execute({ operation: "acquire", repoId, holderId, now });
      assert.ok(lease && typeof lease === "object");

      await epochs.execute({ operation: "begin", repoId, holderId, now, epoch: lease.epoch });
      // Wait inside PostgreSQL on a separate connection longer than the 50ms role timeout.
      await fixture.adminPool.query("SELECT pg_sleep(0.25)");
      await epochs.execute({ operation: "end", repoId, holderId, now });
    } finally {
      await epochs.close();
    }

    const after = (
      await authorityPool.query<{ idle_in_transaction_session_timeout: string }>(
        "SHOW idle_in_transaction_session_timeout",
      )
    ).rows[0]!.idle_in_transaction_session_timeout;
    assert.equal(after, "50ms", "SET LOCAL must revert when the fence transaction ends");
  } finally {
    await authorityPool?.end();
    await fixture.pool.end();
    await fixture.close();
  }
});

async function strict(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>, enabled: boolean) {
  await fixture.adminPool.query(
    enabled ? "ALTER SYSTEM SET synchronous_standby_names='*'" : "ALTER SYSTEM RESET synchronous_standby_names",
  );
  await fixture.adminPool.query("SELECT pg_reload_conf()");
  while (
    (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names !==
    (enabled ? "*" : "")
  ) {
    /* configuration acknowledgement */
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

test(
  "read-only epoch current/floor must not acquire WAL-bearing locks or claim COMMIT phase",
  { timeout: 60_000 },
  async () => {
    const fixture = await pgRuntimeFixture(),
      pool = new Pool({ connectionString: fixture.managementConnectionString, max: 1 }),
      queries: string[] = [];
    const traced = new Proxy(pool, {
      get(target, key) {
        if (key === "connect")
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(connection, method) {
                if (method === "query")
                  return (sql: string, args?: unknown[]) => {
                    queries.push(sql);
                    return connection.query(sql, args);
                  };
                const value = Reflect.get(connection, method);
                return typeof value === "function" ? value.bind(connection) : value;
              },
            });
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const epochs = pgEpochTransactions(traced);
    let pending: ReturnType<typeof epochs.execute> | undefined;
    try {
      await fixture.adminPool.query(
        "INSERT INTO ha_repo_writer_epochs(repo_id,writer_epoch,writer_holder_id,writer_issued_at) VALUES('epoch-read-probe',1,'holder','2026-11-15T00:00:00.000Z')",
      );
      await strict(fixture, true);
      let done = false;
      let commitGuardCalls = 0;
      const read = (operation: "current" | "floor") =>
        withPostgresCommitGuard(
          async () => {
            commitGuardCalls++;
          },
          () =>
            epochs.execute({
              operation,
              repoId: "epoch-read-probe",
              holderId: "holder",
              now: "2026-11-15T00:00:00.000Z",
            }),
        );
      pending = read("current");
      void pending.then(() => {
        done = true;
      });
      let blocked: { pid: number; usename: string; query: string }[] = [];
      while (!done && !blocked.length)
        blocked = (
          await fixture.adminPool.query(
            "SELECT pid,usename,query FROM pg_stat_activity WHERE wait_event='SyncRep' AND state='active'",
          )
        ).rows;
      console.log("EPOCH_CURRENT_SYNCREP", JSON.stringify({ blocked, queries }));
      assert.deepEqual(
        blocked,
        [],
        "epoch current is a snapshot check; its FOR SHARE/COMMIT must not block backup admission or the next canonical write",
      );
      assert.deepEqual(await pending, {
        repoId: "epoch-read-probe",
        holderId: "holder",
        epoch: 1,
        version: 1,
        issuedAt: "2026-11-15T00:00:00.000Z",
      });
      assert.equal(await read("floor"), 1);
      assert.equal(commitGuardCalls, 0, "snapshot reads must leave the enclosing request's COMMIT phase untouched");
      assert.equal(queries.length, 2);
      assert.ok(queries.every((sql) => sql.startsWith("SELECT ") && !/FOR (?:SHARE|UPDATE)/u.test(sql)));

      const request = { repoId: "epoch-read-probe", holderId: "holder", now: "2026-11-15T00:00:00.000Z", epoch: 1 };
      await epochs.execute({ ...request, operation: "begin" });
      const contender = await fixture.adminPool.connect();
      try {
        await contender.query("BEGIN");
        await assert.rejects(
          contender.query("SELECT * FROM ha_repo_writer_epochs WHERE repo_id='epoch-read-probe' FOR UPDATE NOWAIT"),
          { code: "55P03" },
        );
        await contender.query("ROLLBACK");
        done = false;
        pending = withPostgresCommitGuard(
          async () => {
            commitGuardCalls++;
          },
          () => epochs.execute({ ...request, operation: "end" }),
        );
        void pending.then(() => {
          done = true;
        });
        blocked = [];
        while (!done && !blocked.length)
          blocked = (
            await contender.query(
              "SELECT pid,usename,query FROM pg_stat_activity WHERE wait_event='SyncRep' AND state='active'",
            )
          ).rows;
        console.log("EPOCH_FENCE_SYNCREP", JSON.stringify({ blocked, queries }));
        assert.deepEqual(blocked, [], "releasing the read-only held fence must discard row-lock WAL without SyncRep");
        await pending;
        assert.equal(commitGuardCalls, 0);
        await contender.query("BEGIN");
        await contender.query("SELECT * FROM ha_repo_writer_epochs WHERE repo_id='epoch-read-probe' FOR UPDATE NOWAIT");
        await contender.query("ROLLBACK");
      } finally {
        await contender.query("ROLLBACK");
        contender.release();
      }
    } finally {
      await strict(fixture, false);
      await pending;
      await epochs.close();
      await pool.end();
      await fixture.pool.end();
      await fixture.close();
    }
  },
);

test("PG writer epoch preserves continuityFloorEpoch across pre-upgrade and same-center restarts and advances it on retire, switchover floor, higher observed epoch, or migration change", async () => {
  const fixture = await pgRuntimeFixture();
  const pool = new Pool({ connectionString: fixture.managementConnectionString, max: 2 });
  const epochs = pgEpochTransactions(pool);
  const repoId = "pg-continuity-probe";
  const now = "2026-12-15T10:10:00.000Z";
  try {
    // Pre-upgrade row with continuity_floor_epoch = NULL at epoch 96.
    await fixture.adminPool.query(
      "INSERT INTO ha_repo_writer_epochs(repo_id,writer_epoch,writer_holder_id,writer_issued_at) VALUES($1,96,'pre-upgrade-center',$2)",
      [repoId, now],
    );

    // First same-center restart: 96 -> 97, continuityFloorEpoch = 96 (in-flight 96 survives, <= 95 stays fenced).
    const lease97 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-97", now });
    assert.ok(lease97 && typeof lease97 === "object");
    assert.equal(lease97.epoch, 97);
    assert.equal(lease97.continuityFloorEpoch, 96);
    assert.deepEqual(await epochs.execute({ operation: "current", repoId, holderId: "center-97", now }), lease97);

    // Second same-center restart: 97 -> 98, continuityFloorEpoch remains 96.
    const lease98 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-98", now });
    assert.ok(lease98 && typeof lease98 === "object");
    assert.equal(lease98.epoch, 98);
    assert.equal(lease98.continuityFloorEpoch, 96);

    // Retire clears holder & floor; next acquire advances continuityFloorEpoch to 99.
    await epochs.execute({ operation: "retire", repoId, holderId: "center-98", now });
    assert.equal(await epochs.execute({ operation: "current", repoId, holderId: "center-98", now }), null);
    const lease99 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-99", now });
    assert.ok(lease99 && typeof lease99 === "object");
    assert.equal(lease99.epoch, 99);
    assert.equal(lease99.continuityFloorEpoch, 99);

    // Same-center restart preserves floor 99 (99 -> 100, floor stays 99).
    const lease100 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-100", now });
    assert.ok(lease100 && typeof lease100 === "object");
    assert.equal(lease100.epoch, 100);
    assert.equal(lease100.continuityFloorEpoch, 99);

    // Switchover floor advance (retire with floor) fences any holder and advances floor on next acquire.
    await epochs.execute({ operation: "retire", repoId, holderId: "switchover-other-holder", now, floor: 105 });
    assert.equal(await epochs.execute({ operation: "floor", repoId, holderId: "center-106", now }), 105);
    const lease106 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-106", now });
    assert.ok(lease106 && typeof lease106 === "object");
    assert.equal(lease106.epoch, 106);
    assert.equal(lease106.continuityFloorEpoch, 106);

    // Importing a higher observed epoch (> existing 106) advances continuityFloorEpoch to new epoch (121).
    const lease121 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-121", now, floor: 120 });
    assert.ok(lease121 && typeof lease121 === "object");
    assert.equal(lease121.epoch, 121);
    assert.equal(lease121.continuityFloorEpoch, 121);

    // PG migration endpoint switchover writes continuity_floor_epoch = next.epoch and breaks same-center continuity.
    const migRepoId = "pg-continuity-migration";
    const endpoint = await openPgMigrationEndpoint({
      pool,
      repoId: migRepoId,
      scope: { tenantId: "tenant-mig", projectId: "proj-mig", policyEpoch: 0, readers: [] },
    });
    const preMig = await epochs.execute({ operation: "acquire", repoId: migRepoId, holderId: "old-center", now });
    assert.ok(preMig && typeof preMig === "object");
    const activatedRecord = {
      runId: "run-switchover-1",
      source: "sqlite:src",
      target: endpoint.id,
      role: "target" as const,
      phase: "target_activated" as const,
      epoch: 15,
      cut: canonicalLedgerCut(migRepoId, null),
    };
    await endpoint.change(null, activatedRecord, true);
    const persisted = (
      await fixture.adminPool.query<{
        writer_epoch: string;
        continuity_floor_epoch: string | null;
        continuity_epoch: string | null;
        writer_holder_id: string | null;
      }>(
        "SELECT writer_epoch, continuity_floor_epoch, continuity_epoch, writer_holder_id FROM ha_repo_writer_epochs WHERE repo_id=$1",
        [migRepoId],
      )
    ).rows[0]!;
    assert.equal(Number(persisted.writer_epoch), 15);
    assert.equal(Number(persisted.continuity_floor_epoch), 15);
    assert.equal(Number(persisted.continuity_epoch), 15);
    assert.equal(persisted.writer_holder_id, "migration:run-switchover-1");
    const postMig = await epochs.execute({ operation: "acquire", repoId: migRepoId, holderId: "new-center", now });
    assert.ok(postMig && typeof postMig === "object");
    assert.equal(postMig.epoch, 16);
    assert.equal(postMig.continuityFloorEpoch, 16);

    // Mixed-version N <-> N-1 regression (F1):
    // 1) N establishes continuityFloorEpoch = 1 across epochs 1 -> 2.
    const mixedRepoId = "pg-mixed-version-probe";
    const n1 = await epochs.execute({ operation: "acquire", repoId: mixedRepoId, holderId: "n-holder-1", now });
    assert.ok(n1 && typeof n1 === "object");
    assert.equal(n1.epoch, 1);
    assert.equal(n1.continuityFloorEpoch, 1);
    const n2 = await epochs.execute({ operation: "acquire", repoId: mixedRepoId, holderId: "n-holder-2", now });
    assert.ok(n2 && typeof n2 === "object");
    assert.equal(n2.epoch, 2);
    assert.equal(n2.continuityFloorEpoch, 1);

    // 2) Roll back to N-1: N-1 writes a source_resumed migration boundary at epoch 10 (exact N-1 SQL, does not touch
    //    continuity columns), then N-1 reacquires writer at epoch 11 (exact N-1 SQL, overwrites migration holder).
    const resumedRecord = {
      runId: "run-n-minus-1-abort",
      source: "postgres:src",
      target: "postgres:dst",
      role: "source",
      phase: "source_resumed",
      epoch: 10,
      cut: canonicalLedgerCut(mixedRepoId, null),
    };
    await fixture.adminPool.query(
      "UPDATE ha_repo_writer_epochs SET migration_control=$2::jsonb,writer_epoch=$3,writer_holder_id=$4 WHERE repo_id=$1",
      [mixedRepoId, JSON.stringify(resumedRecord), 10, "migration:run-n-minus-1-abort"],
    );
    await fixture.adminPool.query(
      "UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=$3,writer_issued_at=$4 WHERE repo_id=$1",
      [mixedRepoId, 11, "n-minus-1-resumed-holder", now],
    );

    // 3) Upgrade back to N: current() does not expose stale floor 1, and acquire() sets continuityFloorEpoch = 11
    //    so pre-migration epochs (1, 2, 10) are permanently fenced while post-migration N-1 epoch 11 survives.
    const staleCurrent = await epochs.execute({
      operation: "current",
      repoId: mixedRepoId,
      holderId: "n-holder-12",
      now,
    });
    assert.ok(staleCurrent && typeof staleCurrent === "object");
    assert.equal(staleCurrent.continuityFloorEpoch, undefined);
    const nAfterMig = await epochs.execute({
      operation: "acquire",
      repoId: mixedRepoId,
      holderId: "n-holder-12",
      now,
    });
    assert.ok(nAfterMig && typeof nAfterMig === "object");
    assert.equal(nAfterMig.epoch, 12);
    assert.equal(nAfterMig.continuityFloorEpoch, 11);

    // 4) Roll back to N-1 again: exact N-1 retire (keeps continuity columns stale) -> exact N-1 acquire (epoch 13).
    await fixture.adminPool.query(
      "UPDATE ha_repo_writer_epochs SET writer_holder_id=NULL,writer_issued_at=NULL WHERE repo_id=$1 AND writer_holder_id=$2",
      [mixedRepoId, "n-holder-12"],
    );
    await fixture.adminPool.query(
      "UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=$3,writer_issued_at=$4 WHERE repo_id=$1",
      [mixedRepoId, 13, "n-minus-1-after-retire", now],
    );

    // 5) Upgrade back to N: acquire() sets continuityFloorEpoch = 13 (fencing pre-retire epoch 12), and next N restart keeps 13.
    const nAfterRetire = await epochs.execute({
      operation: "acquire",
      repoId: mixedRepoId,
      holderId: "n-holder-14",
      now,
    });
    assert.ok(nAfterRetire && typeof nAfterRetire === "object");
    assert.equal(nAfterRetire.epoch, 14);
    assert.equal(nAfterRetire.continuityFloorEpoch, 13);
    const nNext = await epochs.execute({
      operation: "acquire",
      repoId: mixedRepoId,
      holderId: "n-holder-15",
      now,
    });
    assert.ok(nNext && typeof nNext === "object");
    assert.equal(nNext.epoch, 15);
    assert.equal(nNext.continuityFloorEpoch, 13);

    // 6) First-ever upgrade from an N-1 row that previously ran source_resumed (epoch 20) + N-1 acquire (epoch 21)
    //    with NULL continuity columns: N sets continuityFloorEpoch = 21 (fencing pre-migration <= 20, keeping 21).
    const preMigRepoId = "pg-pre-upgrade-source-resumed";
    await fixture.adminPool.query(
      "INSERT INTO ha_repo_writer_epochs(repo_id,writer_epoch,writer_holder_id,writer_issued_at,migration_control) VALUES($1,21,'n-minus-1-resumed',$2,$3::jsonb)",
      [preMigRepoId, now, JSON.stringify({ ...resumedRecord, epoch: 20 })],
    );
    const firstAfterPreMig = await epochs.execute({
      operation: "acquire",
      repoId: preMigRepoId,
      holderId: "n-holder-22",
      now,
    });
    assert.ok(firstAfterPreMig && typeof firstAfterPreMig === "object");
    assert.equal(firstAfterPreMig.epoch, 22);
    assert.equal(firstAfterPreMig.continuityFloorEpoch, 21);
  } finally {
    await epochs.close();
    await pool.end();
    await fixture.pool.end();
    await fixture.close();
  }
});
