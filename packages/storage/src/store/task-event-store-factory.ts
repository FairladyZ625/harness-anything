import {
  makeSqliteTaskEventStore,
  type SqliteCanonicalEventStore,
  type SqliteTaskEventStoreOptions,
} from "./sqlite-task-event-store.ts";
import { activateEmptyCanonicalGeneration, resolveActiveGeneration } from "./sqlite-event-store.ts";
import { resolveStorageBackend, unsupportedStorageBackendError } from "../storage-backend.ts";
import type { LedgerEventStorePort as KernelLedgerEventStorePort } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import type { PostgresStorageBackendConfig, PGliteStorageBackendConfig } from "../storage-backend.ts";
import { makePgCanonicalEventStore } from "../postgres/pg-canonical-event-store.ts";
import { attachSqliteGitFollower } from "./sqlite-git-outbox-publisher.ts";
import { attachWorktreeMaterializer } from "../worktree-materialization.ts";
import { canonicalDocumentClaims } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { attachPgGitFollower } from "../pg/pg-git-outbox-publisher.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { createSqlTaskQueryReader } from "../pg/sql-task-query-reader.ts";

// Ordinary attachment cannot bypass activation with an explicit old generation.
// Offline conversion opens its source through the read-only SQLite storage port.
const selectGeneration = (options: SqliteTaskEventStoreOptions): SqliteTaskEventStoreOptions => {
  const rootInput = options.rootInput ?? options.rootDir;
  if (options.generation !== undefined && options.generation !== 3)
    throw new Error("ordinary readers and writers require generation 3; old generations are offline inputs");
  if (rootInput === undefined) return options;
  return { ...options, generation: resolveActiveGeneration({ rootInput, repoId: options.repoId }) };
};

export type PostgresTaskEventStoreOptions = Omit<SqliteTaskEventStoreOptions, "storage" | "attachGitFollower"> & {
  readonly storage: PostgresStorageBackendConfig;
};
export type PGliteTaskEventStoreOptions = Omit<SqliteTaskEventStoreOptions, "storage" | "attachGitFollower"> & {
  readonly storage: PGliteStorageBackendConfig;
};
type TaskEventStoreFactoryOptions = Omit<SqliteTaskEventStoreOptions, "storage" | "attachGitFollower"> & {
  readonly storage?: SqliteTaskEventStoreOptions["storage"] | PostgresStorageBackendConfig | PGliteStorageBackendConfig;
  readonly attachGitFollower?: SqliteTaskEventStoreOptions["attachGitFollower"];
};
type RuntimeCanonicalEventStore = KernelLedgerEventStorePort & {
  readonly pruneReplicationLog?: (beforeSequence: number) => void;
};

function selectBackend(options: TaskEventStoreFactoryOptions): asserts options is SqliteTaskEventStoreOptions {
  const backend = resolveStorageBackend(options);
  if (backend.backend !== "sqlite") throw unsupportedStorageBackendError(backend.backend);
}

export function makeTaskEventStore(options: PostgresTaskEventStoreOptions): KernelLedgerEventStorePort;
export function makeTaskEventStore(options: PGliteTaskEventStoreOptions): KernelLedgerEventStorePort;
export function makeTaskEventStore(options: SqliteTaskEventStoreOptions): SqliteCanonicalEventStore;
export function makeTaskEventStore(options: TaskEventStoreFactoryOptions): RuntimeCanonicalEventStore;
export function makeTaskEventStore(
  options: TaskEventStoreFactoryOptions,
): SqliteCanonicalEventStore | KernelLedgerEventStorePort {
  if (options.storage?.backend === "postgres" || options.storage?.backend === "pglite")
    return makePgCanonicalEventStore({
      ...(options as PostgresTaskEventStoreOptions | PGliteTaskEventStoreOptions),
      createReader: createSqlTaskQueryReader,
      attachGitFollower:
        options.mode === undefined || options.mode === "local"
          ? attachPgGitFollower
          : (context) =>
              attachWorktreeMaterializer({
                ...context,
                cut: () => canonicalLedgerCut(options.repoId, context.head()),
                withProjection: context.reader.withSession,
                materializeTree: () => context.options.storage.materialize !== false,
              }),
    } as Parameters<typeof makePgCanonicalEventStore>[0]);
  selectBackend(options);
  const selected = selectGeneration(options);
  return makeSqliteTaskEventStore({
    ...selected,
    attachGitFollower:
      selected.mode === undefined || selected.mode === "local"
        ? (selected.attachGitFollower ?? attachSqliteGitFollower)
        : selected.mode === "remote-center"
          ? attachSqliteWorktree
          : undefined,
    ...(options.activationPreflight === undefined && selected.generation === 3
      ? { activationPreflight: activateEmptyCanonicalGeneration }
      : {}),
  });
}
function attachSqliteWorktree(context: import("./sqlite-task-event-store.ts").SqliteGitFollowerMountContext) {
  const { options } = context;
  const retired = new Map<string, string>();
  const tree = attachWorktreeMaterializer({
    options,
    rootInput: context.input,
    cut: context.cut,
    readContentBlob: context.readContent,
    withProjection: (read) => {
      if (!options.withMaterializationProjection)
        throw new TaskEventStoreError("publication_indeterminate", "Materialization projection is unavailable");
      return options.withMaterializationProjection((q) => {
        const cut = q.readCut();
        if (cut.status !== "ready" || cut.watermark !== context.cut().revision)
          throw new TaskEventStoreError(
            "publication_indeterminate",
            "Materialization projection has not reached the accepted cut",
          );
        return read(q);
      });
    },
    materializeTree: () => true,
    writable: () => {
      if (options.mutable === false) throw new TaskEventStoreError("invalid_write_plan", "event reader is read-only");
    },
    acceptedRetired: () => retired,
    retainRetiredPaths: (paths) => {
      if (paths) for (const path of paths) retired.delete(path);
      else retired.clear();
    },
  });
  return {
    ...tree,
    onAccepted: (
      bundle: import("@harness-anything/kernel/internal/ports/task-event-store.ts").CanonicalWriteBundle,
    ) => {
      for (const member of [...(bundle.preceding ?? []), bundle])
        for (const claim of canonicalDocumentClaims(member.event)) retired.set(claim.path, claim.sha256);
    },
  };
}
export function makeTaskEventReader(options: PostgresTaskEventStoreOptions): KernelLedgerEventStorePort;
export function makeTaskEventReader(options: PGliteTaskEventStoreOptions): KernelLedgerEventStorePort;
export function makeTaskEventReader(options: SqliteTaskEventStoreOptions): SqliteCanonicalEventStore;
export function makeTaskEventReader(options: TaskEventStoreFactoryOptions): RuntimeCanonicalEventStore;
export function makeTaskEventReader(
  options: TaskEventStoreFactoryOptions,
): SqliteCanonicalEventStore | KernelLedgerEventStorePort {
  if (options.storage?.backend === "postgres" || options.storage?.backend === "pglite")
    return makePgCanonicalEventStore({
      ...(options as PostgresTaskEventStoreOptions | PGliteTaskEventStoreOptions),
      mutable: false,
      createReader: createSqlTaskQueryReader,
    } as Parameters<typeof makePgCanonicalEventStore>[0]);
  selectBackend(options);
  return makeSqliteTaskEventStore({ ...selectGeneration(options), mutable: false });
}
export type { SqliteCanonicalEventStore, SqliteTaskEventStoreOptions } from "./sqlite-task-event-store.ts";
export type { LedgerEventStorePort } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
export type {
  PGliteStorageBackendConfig,
  PostgresStorageBackendConfig,
  ResolvedStorageBackend,
  SqliteStorageBackendConfig,
  StorageBackend,
  StorageBackendConfig,
  StorageBackendOptions,
  StorageScope,
} from "../storage-backend.ts";
export { readCertifiedGitFollower, type CertifiedGitFollower } from "./sqlite-task-event-publication.ts";
