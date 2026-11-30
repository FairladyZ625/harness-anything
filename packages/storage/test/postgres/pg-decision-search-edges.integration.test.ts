// harness-test-tier: integration
import test from "node:test";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { assertDecisionSearchEdges } from "./decision-search-edges.fixture.ts";
import {
  assertPgAuditSkipsUnusedEventReadIndexesAndSummaries,
  assertPgDecisionDocumentSearchTriggerPathFilter,
  assertPgDecisionSearchRebuildBitForBitParity,
} from "./pg-decision-search-rebuild-parity.fixture.ts";

test("PG positions retain SQLite's complete Unicode61 literal phrase contract", async () => {
  const fixture = await pgRuntimeFixture();
  try {
    await assertDecisionSearchEdges(fixture.adminPool, "postgres");
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});

test("rebuildPgDecisionSearchAll matches per-decision refreshPgDecisionSearch bit-for-bit on PG and openGauss fallback", async () => {
  await assertPgDecisionSearchRebuildBitForBitParity();
});

test("ha_decision_document_search_invalidate/delete triggers filter non-decision document paths", async () => {
  await assertPgDecisionDocumentSearchTriggerPathFilter();
});

test("auditPgProjectionRows skips unused event read indexes and default event summaries while keeping full parity", async () => {
  await assertPgAuditSkipsUnusedEventReadIndexesAndSummaries();
});
