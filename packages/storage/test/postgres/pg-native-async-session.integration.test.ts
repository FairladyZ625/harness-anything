// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { openPgNativeAsyncSession } from "../../src/pg/pg-native-async-session.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

test("native async PostgreSQL session executes event-store and writer-epoch calls on pg.Pool", async () => {
  const fixture = await pgRuntimeFixture();
  const session = await openPgNativeAsyncSession({
    connectionString: fixture.connectionString,
    authorityConnectionString: fixture.managementConnectionString,
    requireRuntimeRole: true,
    repoId: "native-async-session",
    scope: {
      tenantId: "tenant-native-async-session",
      projectId: "project-native-async-session",
      policyEpoch: 1,
      readers: [],
    },
  });
  try {
    assert.equal(await session.canonical({ operation: "head" }), null);
    assert.equal(
      await session.epoch({
        operation: "current",
        repoId: "native-async-session",
        holderId: "test-holder",
        now: new Date().toISOString(),
      }),
      null,
    );
  } finally {
    await session.close();
    await fixture.close();
  }
});
