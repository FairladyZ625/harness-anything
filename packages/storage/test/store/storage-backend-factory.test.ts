// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { createEntityStore, openEntityStore } from "../../src/store/entity-store.ts";
import {
  makeTaskEventReader,
  makeTaskEventStore,
  resolveStorageBackend,
  type LedgerEventStorePort,
  type PostgresStorageBackendConfig,
  type SqliteCanonicalEventStore,
  type StorageBackendOptions,
  type StorageScope,
} from "../../src/store/task-event-store.ts";
import { compileEntityUpsert } from "@harness-anything/kernel/internal/domain/entity-event-compile.ts";
import { validateReceiptAcceptance } from "@harness-anything/kernel/internal/domain/receipt-acceptance.ts";
import { attachReceiptAcceptance } from "@harness-anything/kernel/internal/composition/receipt-acceptance.ts";
import { makePgCanonicalEventStore } from "../../src/postgres/pg-canonical-event-store.ts";
import type { EntityDeclarationStorePort, StoredEntity } from "../../src/store/entity-store.ts";
import {
  makeTaskProjectionReader,
  type TaskProjectionPort,
  type TaskProjectionReaderPort,
} from "../../src/projection/rebuildable-task-projection.ts";
import { withTempStore } from "./helpers.ts";

const scope: StorageScope = {
  tenantId: "tenant-a",
  projectId: "project-a",
  readers: ["reader-a"],
  policyEpoch: 7,
};

test("storage config defaults to SQLite and resolves one nested config field", () => {
  assert.deepEqual(resolveStorageBackend(), { backend: "sqlite" });
  assert.deepEqual(resolveStorageBackend({ storage: { backend: "sqlite", scope } }), {
    backend: "sqlite",
    scope,
  });
  withTempStore((rootDir) => {
    const store = makeTaskEventStore({ repoId: "backend-route", rootDir, storage: { scope } });
    assert.equal("scope" in store, false);
    assert.equal(typeof store.append, "function");
    assert.equal(store.ledgerMetadata().storage, "sqlite");
  });
  assert.deepEqual(
    resolveStorageBackend({ storage: { backend: "pglite", dataDir: "memory://backend-route", scope } }),
    {
      backend: "pglite",
      dataDir: "memory://backend-route",
      scope,
    },
  );
});

test("PostgreSQL canonical store declares postgres storage metadata for receipt acceptance", async () => {
  const opId = "op-pg-receipt-1";
  const candidate = compileEntityUpsert({
    entityKind: "agent",
    entity: {
      schema: "agent-declaration/v1",
      id: "pg-receipt-agent",
      name: "PG Receipt",
      instructions: "Shared source",
      runtimes: [{ type: "codex" }],
    },
    eventId: "ev-pg-receipt-1",
    opId,
    workspaceRevision: 1,
    actor: { principal: { personId: "test" }, executor: null },
    source: "local",
    occurredAt: "2026-11-28T00:00:00.000Z",
  });
  const pgStore = makePgCanonicalEventStore({
    repoId: "postgres-route",
    storage: { backend: "postgres", connectionString: "postgres://unused", scope },
    createReader: () =>
      ({
        executeCanonical: (request) => {
          if (request.operation === "head") return { revision: 1, opId, eventDigest: `sha256:${"a".repeat(64)}` };
          if (request.operation === "outcome")
            return {
              opId,
              status: "accepted_durable",
              firstRevision: 1,
              lastRevision: 1,
              recordedAt: "2026-11-28T00:00:00.000Z",
              memberOpIds: [opId],
            };
          if (request.operation === "event") return candidate.event;
          return null;
        },
        close: () => undefined,
      }) as never,
  });
  try {
    assert.equal(pgStore.canonicalRef, "postgres:canonical");
    assert.equal(pgStore.ledgerMetadata().storage, "postgres");
    const receipt = attachReceiptAcceptance({ outcome: "applied", opId }, pgStore, {
      readCut: () => ({ watermark: 1 }),
    } as never);
    assert.equal(receipt.status, "accepted_durable");
    assert.equal(receipt.acceptance?.storage, "postgres");
    assert.equal(receipt.evidence, `postgres-command:${opId}`);
    assert.deepEqual(validateReceiptAcceptance(receipt as unknown as Record<string, unknown>), []);
  } finally {
    await pgStore.drain();
  }
});

test("postgres factories require explicit scope before connecting", () => {
  assert.throws(
    () =>
      makeTaskEventStore({
        repoId: "postgres-route",
        rootDir: "/tmp/unused",
        storage: { backend: "postgres", connectionString: "postgres://localhost/ha" },
      }),
    /PostgreSQL storage requires tenant, project, and non-negative policy epoch scope/u,
  );
  assert.throws(
    () =>
      makeTaskEventReader({
        repoId: "postgres-route",
        rootDir: "/tmp/unused",
        storage: { backend: "postgres", connectionString: "postgres://localhost/ha" },
      }),
    /PostgreSQL storage requires tenant, project, and non-negative policy epoch scope/u,
  );
  assert.throws(
    () =>
      openEntityStore("/tmp/unused", { storage: { backend: "postgres", connectionString: "postgres://localhost/ha" } }),
    /requires tenant, project, and non-negative policy epoch scope/u,
  );
  assert.throws(
    () =>
      makeTaskProjectionReader({
        repoId: "scope-required",
        storage: { backend: "postgres", connectionString: "postgres://localhost/ha" },
      }),
    /requires tenant, project, and non-negative policy epoch scope/u,
  );
});

test("injected entity readers interpret the same accepted declaration for every storage config", () => {
  const candidate = compileEntityUpsert({
      entityKind: "agent",
      entity: {
        schema: "agent-declaration/v1",
        id: "neutral-agent",
        name: "Neutral",
        instructions: "Shared source",
        runtimes: [{ type: "codex" }],
      },
      eventId: "neutral-agent-event",
      opId: "neutral-agent-op",
      workspaceRevision: 1,
      actor: { principal: { personId: "test" }, executor: null },
      source: "local",
      occurredAt: "2026-11-04T00:00:00.000Z",
    }),
    source = {
      readBatch: (cursor: string | null) => ({
        sourceRevision: 1,
        events: cursor === null ? [candidate.event] : [],
        cursor: "1",
        done: true,
        accessedItems: cursor === null ? 1 : 0,
      }),
      readContentBlob: (sha: string) => {
        const body = candidate.blobs.find((blob) => blob.sha256 === sha)?.body;
        return body === undefined ? null : new TextEncoder().encode(body);
      },
    };
  const expected = createEntityStore(source).get("agent", "neutral-agent");
  assert.ok(expected);
  for (const config of [
    { storage: { backend: "sqlite", scope } },
    { storage: { backend: "postgres", connectionString: "postgres://unused", scope } },
    { storage: { backend: "pglite", scope } },
  ] satisfies StorageBackendOptions[]) {
    const store = createEntityStore(source, config);
    assert.deepEqual(store.get("agent", "neutral-agent"), expected);
    assert.deepEqual(store.list("agent"), [expected]);
    assert.equal(store.get("agent", "missing"), null);
  }
});

const emptyEventSource = {
  readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
  readContentBlob: () => null,
};

test("all projection factories reject invalid catch-up limits before opening storage", () => {
  for (const storage of [
    { backend: "sqlite" as const },
    { backend: "postgres" as const, connectionString: "postgres://unused", scope },
    { backend: "pglite" as const, scope },
  ])
    for (const catchUpLimit of [0, 4097, 1.5]) {
      assert.throws(
        () => makeTaskProjection({ rootDir: "/unused", eventStore: null as never, storage, catchUpLimit }),
        /catch-up limit/u,
      );
    }
});

declare const ledgerPort: LedgerEventStorePort;
declare const projectionPort: TaskProjectionPort;
declare const projectionReaderPort: TaskProjectionReaderPort;
declare const entityStorePort: EntityDeclarationStorePort;

function postgresStoreRoute(): LedgerEventStorePort {
  return makeTaskEventStore({
    repoId: "typed-postgres-route",
    storage: { backend: "postgres", connectionString: "postgres://localhost/ha" },
  });
}
function sqliteStoreRoute(): SqliteCanonicalEventStore {
  return makeTaskEventStore({ repoId: "typed-sqlite-route" });
}
function postgresProjectionRoute(): TaskProjectionPort {
  return makeTaskProjection({
    rootDir: "/unused-for-postgres",
    eventStore: ledgerPort,
    storage: { backend: "postgres", connectionString: "postgres://localhost/ha" },
  });
}
function postgresProjectionReaderRoute(): TaskProjectionReaderPort {
  return makeTaskProjectionReader({
    repoId: "typed-projection-reader",
    storage: { backend: "postgres", connectionString: "postgres://localhost/ha", scope },
  });
}
function postgresEntityStoreRoute(): EntityDeclarationStorePort {
  return createEntityStore(emptyEventSource, {
    storage: { backend: "postgres", connectionString: "postgres://localhost/ha" },
  });
}
function syncPortMethodTypes() {
  const syncLedgerRead: ReturnType<LedgerEventStorePort["read"]> = ledgerPort.read();
  const syncProjectionRead: ReturnType<TaskProjectionPort["read"]> = projectionPort.read("task");
  const syncProjectionReaderClose: ReturnType<TaskProjectionReaderPort["close"]> = projectionReaderPort.close();
  const syncEntityRead: StoredEntity | null = entityStorePort.get("agent", "agent");
  return [syncLedgerRead, syncProjectionRead, syncProjectionReaderClose, syncEntityRead];
}
void [
  postgresStoreRoute,
  sqliteStoreRoute,
  postgresProjectionRoute,
  postgresProjectionReaderRoute,
  postgresEntityStoreRoute,
];
void syncPortMethodTypes;

function rejectsLegacyTopLevelConfig(): void {
  // @ts-expect-error SQL projection construction needs canonical metadata, beyond a replay-only event source.
  makeTaskProjection({
    rootDir: "/unused",
    eventStore: { ...emptyEventSource, readHead: () => null },
    storage: { backend: "postgres", connectionString: "postgres://unused", scope },
  });
  // @ts-expect-error backend belongs inside the single storage config field.
  const backendOption: StorageBackendOptions = { backend: "postgres" };
  // @ts-expect-error connectionString belongs inside the postgres storage config.
  const connectionStringOption: StorageBackendOptions = { connectionString: "postgres://localhost/ha" };
  // @ts-expect-error postgres requires its connection string in the storage config.
  const incompletePostgresConfig: PostgresStorageBackendConfig = { backend: "postgres" };
  void [backendOption, connectionStringOption, incompletePostgresConfig];
}
void rejectsLegacyTopLevelConfig;
