// harness-test-tier: integration
import test from "node:test";
import { join } from "node:path";
import { assertRuntimeProviderBytes } from "../runtime-provider-bytes.assertions.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { withTempStoreAsync } from "../store/helpers.ts";
import { assertRuntimeIndexReplacement } from "./pg-runtime-index-replacement.fixture.ts";

test("sqlite preserves accepted opaque provider bytes", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const store = makeTaskEventStore({ repoId: "provider-bytes", rootDir, storage: { backend: "sqlite" } });
    try {
      assertRuntimeProviderBytes(store);
    } finally {
      await store.drain();
    }
  });
});

test("isolated PG candidate: retiring only the expression index repairs the same accepted bytes", async () => {
  const fixture = await pgRuntimeFixture();
  try {
    await assertRuntimeIndexReplacement(fixture.pool, fixture.adminPool, {
      tenantId: "candidate",
      projectId: "candidate",
      policyEpoch: 1,
    });
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});

test("PG preserves accepted opaque provider bytes", async () => {
  const fixture = await pgRuntimeFixture(),
    storage = {
      backend: "postgres" as const,
      connectionString: fixture.connectionString,
      scope: { tenantId: "provider", projectId: "provider", policyEpoch: 1 },
    },
    store = makeTaskEventStore({ repoId: "provider-bytes", rootDir: join(fixture.root, "workspace"), storage });
  try {
    assertRuntimeProviderBytes(store);
  } finally {
    await store.drain();
    await fixture.pool.end();
    await fixture.close();
  }
});
