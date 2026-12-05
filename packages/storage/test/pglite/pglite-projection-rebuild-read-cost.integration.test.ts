// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { createPGliteStorageBackend } from "../../src/pglite/storage-backend.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { eventAt } from "../store/task-event-store.fixtures.ts";
import { pgliteIntegrationSuite } from "./pglite-runtime.fixture.ts";

const SOURCE_EVENTS_SQL =
    "SELECT event_json,readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
  TASK_SNAPSHOT_SCAN_SQL =
    "SELECT snapshot FROM ha_task_snapshots WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 ORDER BY task_id";

pgliteIntegrationSuite("PGlite projection rebuild read cost", () => {
  test("full replays do not rescan the source events for summary readiness", async () => {
    const repoId = "projection-rebuild-read-cost",
      scope = { tenantId: "projection-rebuild-read-cost", projectId: "p", policyEpoch: 0 },
      backend = await createPGliteStorageBackend({ repoId, storage: { backend: "pglite", scope } });
    try {
      const bundles = Array.from({ length: 2_000 }, (_, index) => {
        const event = eventAt(index + 1);
        return { event, plan: taskLifecycleWritePlan(event), blobs: [] };
      });
      await backend.eventStore.append({ ...bundles.at(-1)!, preceding: bundles.slice(0, -1) }, 0, {
        repoId,
        holderId: "projection-rebuild-read-cost",
        epoch: 1,
      });
      await backend.pool.query("ANALYZE");

      for (let replay = 0; replay < 3; replay++) {
        await withPostgresTransaction(
          backend.pool,
          async (client) => {
            const raw = client.query.bind(client),
              reads = new Map<string, number>(),
              statements: string[] = [];
            client.query = (async (sql: unknown, ...rest: unknown[]) => {
              const result = await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly unknown[] }>)(
                  sql,
                  ...rest,
                ),
                query = typeof sql === "string" ? sql : (sql as { readonly text?: string }).text;
              if (query !== undefined) statements.push(query.replace(/\s+/gu, " ").trim());
              if (query !== undefined && /^\s*(?:SELECT|WITH)\b/iu.test(query)) {
                const explainSql = `EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${query}`,
                  explain = typeof sql === "string" ? [explainSql, ...rest] : [{ ...sql, text: explainSql }],
                  plan = (
                    await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly any[] }>)(...explain)
                  ).rows![0]!["QUERY PLAN"][0].Plan,
                  scanRows = (node: Record<string, any>): number => {
                    const own = /Scan$/u.test(node["Node Type"] ?? "")
                      ? ((node["Actual Rows"] ?? 0) +
                          (node["Rows Removed by Filter"] ?? 0) +
                          (node["Rows Removed by Index Recheck"] ?? 0)) *
                        (node["Actual Loops"] ?? 1)
                      : 0;
                    return (
                      own +
                      (node.Plans ?? []).reduce(
                        (total: number, child: Record<string, any>) => total + scanRows(child),
                        0,
                      )
                    );
                  };
                const key = query.replace(/\s+/gu, " ").trim();
                reads.set(key, (reads.get(key) ?? 0) + scanRows(plan));
              }
              return result;
            }) as typeof client.query;
            try {
              const source = await client.query<{ readonly event_json: string; readonly readers: readonly string[] }>(
                  SOURCE_EVENTS_SQL,
                  [scope.tenantId, scope.projectId, repoId],
                ),
                events = source.rows.map(({ event_json }) => JSON.parse(event_json) as PersistedCanonicalEventV1),
                replayEvents = replay === 2 ? events.slice(0, -1) : events,
                readers = new Map(source.rows.map((row, index) => [events[index]!.opId, row.readers]));
              await rebuildPgProjection(client, scope, {
                events: replayEvents,
                sourceRevision: events.at(-1)!.workspaceRevision,
                readEventReaders: (event) => readers.get(event.opId) ?? [],
                readContentBlob: async () => null,
              });
            } finally {
              client.query = raw as typeof client.query;
            }
            const sourceEventRows = reads.get(SOURCE_EVENTS_SQL),
              fullTaskSnapshotScans = statements.filter((query) => query === TASK_SNAPSHOT_SCAN_SQL).length,
              wholeTableSummaryCheck = statements.find(
                (query) => query.includes("ha_event_summary_state") && query.includes("summary_json IS NULL"),
              );
            assert.equal(sourceEventRows, 2_000);
            assert.equal(
              fullTaskSnapshotScans,
              0,
              `complete buffered replay must not read the full task snapshot table: ${JSON.stringify(Object.fromEntries(reads))}`,
            );
            assert.equal(
              wholeTableSummaryCheck !== undefined,
              replay === 2,
              replay === 2
                ? "partial replay must retain the pending-summary check"
                : "full replay should not scan all events again to determine summary readiness",
            );
            const sqlRowsRead = [...reads.values()].reduce((total, rows) => total + rows, 0);
            if (replay !== 2)
              assert.ok(
                sqlRowsRead <= 2_001,
                `full replay SQL row reads exceeded the unchanged G38 slope budget: ${sqlRowsRead}; ${JSON.stringify(Object.fromEntries(reads))}`,
              );
          },
          scope,
        );
      }
    } finally {
      await backend.close();
    }
  });
});
