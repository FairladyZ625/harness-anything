// harness-test-tier: integration
import test from "node:test";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { assertSessionIndexes } from "./pg-session-index.fixture.ts";

test("PG task sessions and batches exclude unrelated session history", async () => {
  const fixture = await pgRuntimeFixture();
  try {
    const started = performance.now();
    const { startupMs, migrationMs } = fixture;
    const timing = { startupMs, migrationMs, writeMs: 0, projectionMs: 0, analyzeMs: 0 };
    await assertSessionIndexes(fixture.pool, fixture.adminPool, "postgres", timing);
    const seedMs = Object.values(timing).reduce((sum, ms) => sum + ms, 0);
    const probeMs = performance.now() - started - timing.writeMs - timing.projectionMs - timing.analyzeMs;
    console.log(
      JSON.stringify({
        g38Timing: { backend: "postgres", dimension: "session-index", size: 100200, ...timing, seedMs, probeMs },
      }),
    );
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});
