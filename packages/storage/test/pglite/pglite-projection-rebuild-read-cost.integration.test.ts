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

      for (let replay = 0; replay < 2; replay++) {
        await withPostgresTransaction(
          backend.pool,
          async (client) => {
            const raw = client.query.bind(client),
              reads = new Map<string, number>();
            client.query = (async (sql: unknown, ...rest: unknown[]) => {
              const result = await (raw as (...args: unknown[]) => Promise<{ readonly rows?: readonly unknown[] }>)(
                  sql,
                  ...rest,
                ),
                query = typeof sql === "string" ? sql : (sql as { readonly text?: string }).text;
              if (
                query !== undefined &&
                /^\s*(?:SELECT|WITH)\b/iu.test(query) &&
                query.includes("ha_events") &&
                (query.includes("summary_json IS NULL") || query.includes("event_json,readers"))
              ) {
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
                reads.set(query.replace(/\s+/gu, " ").trim(), scanRows(plan));
              }
              return result;
            }) as typeof client.query;
            try {
              const source = await client.query<{ readonly event_json: string; readonly readers: readonly string[] }>(
                  "SELECT event_json,readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
                  [scope.tenantId, scope.projectId, repoId],
                ),
                events = source.rows.map(({ event_json }) => JSON.parse(event_json) as PersistedCanonicalEventV1),
                readers = new Map(source.rows.map((row, index) => [events[index]!.opId, row.readers]));
              await rebuildPgProjection(client, scope, {
                events,
                sourceRevision: events.at(-1)!.workspaceRevision,
                readEventReaders: (event) => readers.get(event.opId) ?? [],
                readContentBlob: async () => null,
              });
            } finally {
              client.query = raw as typeof client.query;
            }
            const sourceEventRows = reads.get(
                "SELECT event_json,readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY revision",
              ),
              wholeTableSummaryCheck = [...reads].find(
                ([query]) => query.includes("SELECT 1 FROM ha_events e") && query.includes("summary_json IS NULL"),
              );
            assert.equal(sourceEventRows, 2_000);
            assert.equal(
              wholeTableSummaryCheck,
              undefined,
              "full replay should not scan all events again to determine summary readiness",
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
