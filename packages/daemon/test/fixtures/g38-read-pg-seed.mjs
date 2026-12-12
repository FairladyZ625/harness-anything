import assert from "node:assert/strict";
import { withPostgresTransaction } from "../../../storage/src/postgres/transaction.ts";
import { makePostgresTaskEventStore } from "../../../storage/src/postgres/pg-task-event-store.ts";
import { rebuildPgProjection } from "../../../storage/src/pg/pg-task-event-materialize.ts";
import { seedReadLedger, READ_HISTORY_BATCH_SIZE } from "./g38-read-ledger.mjs";

export async function rebuildReadProjection(pool) {
  await withPostgresTransaction(
    pool,
    async (client) => {
      const keys = ["g38", "read", "g38-read"];
      const rows = (
        await client.query(
          "SELECT event_json,readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
          keys,
        )
      ).rows;
      const events = rows.map((row) => JSON.parse(row.event_json));
      const readers = new Map(rows.map((row, index) => [events[index].opId, row.readers]));
      await rebuildPgProjection(
        client,
        { tenantId: "g38", projectId: "read", policyEpoch: 0 },
        {
          events,
          sourceRevision: events.at(-1)?.workspaceRevision ?? 0,
          readEventReaders: (event) => readers.get(event.opId) ?? [],
          readContentBlob: async (sha256) =>
            (
              await client.query(
                "SELECT body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
                ["g38", "read", sha256],
              )
            ).rows[0]?.body ?? null,
        },
      );
    },
    { tenantId: "g38", projectId: "read", policyEpoch: 0, readers: [] },
  );
}

export async function seedPgReadLedger(options, dimension, size) {
  // Commit the same bounded receipts and blobs. Only the final cut is queried, so
  // use the production buffered replay once instead of projecting every intermediate cut.
  const writer = makePostgresTaskEventStore(options);
  const bundles = [],
    writerFence = { repoId: "g38-read", holderId: "read-fixture", epoch: 1 };
  let collecting = false;
  const seeded = await seedReadLedger(
    {
      append: async (bundle) => {
        if (collecting) bundles.push(bundle);
        else await writer.append(bundle, bundle.event.workspaceRevision - 1, writerFence);
      },
      beginHistory: () => {
        collecting = true;
      },
    },
    dimension,
    size,
  );
  // Both selected and historical command results stay bounded: a single all-history
  // command would make receipt hydration another growing input, beyond this axis.
  let accepted;
  for (let offset = 0; offset < bundles.length; offset += READ_HISTORY_BATCH_SIZE) {
    const batch = bundles.slice(offset, offset + READ_HISTORY_BATCH_SIZE),
      baseRevision = batch[0].event.workspaceRevision - 1,
      last = batch.pop();
    accepted = await writer.append({ ...last, preceding: batch }, baseRevision, writerFence);
  }
  assert.equal(
    accepted.cut.revision,
    seeded.baseRevision + seeded.growth,
    "PG fixture did not seed the committed collection size",
  );
}
