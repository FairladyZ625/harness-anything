import { resolveHarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import type { CanonicalWriteBundle } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import {
  makePgCanonicalEventStore,
  makePgTaskProjection,
  openPgNativeAsyncSession,
  openPgWriterEpoch,
  resolvePostgresEventStoreScope,
  type PgNativeAsyncSession,
  type PostgresStorageBackendConfig,
  type WriterEpochFenceDescriptor,
} from "@harness-anything/storage/pg";
import { CLOUD_WRITER_ROOT, type CloudWriterRepository } from "./cloud-writer-shard.ts";

/**
 * Opens one repository for a cloud single-writer shard on PostgreSQL: it acquires the repository's
 * writer epoch, then binds the driver-pure PG canonical store and projection to that epoch. Shard
 * writes commit through an in-process async pg.Pool. Direct store reads keep the synchronous port
 * so existing callers can inspect the committed ledger. No Git follower is attached.
 */
export function openPgCloudWriterRepository(options: {
  readonly repoId: string;
  readonly storage: PostgresStorageBackendConfig;
  readonly stateRoot: string;
  readonly holderId?: string;
}): CloudWriterRepository & { readonly fence: WriterEpochFenceDescriptor; readonly close: () => Promise<void> } {
  const authority = openPgWriterEpoch({
    stateRoot: options.stateRoot,
    storage: options.storage,
    ...(options.holderId === undefined ? {} : { holderId: options.holderId }),
  });
  try {
    const lease = authority.acquire(options.repoId),
      fence: WriterEpochFenceDescriptor = {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: options.stateRoot,
        repoId: options.repoId,
        epoch: lease.epoch,
        holderId: lease.holderId,
      },
      scope = resolvePostgresEventStoreScope(options.storage.scope),
      store = makePgCanonicalEventStore({
        repoId: options.repoId,
        rootDir: CLOUD_WRITER_ROOT,
        storage: options.storage,
        writerFence: () => fence,
      }),
      projection = makePgTaskProjection({ rootDir: CLOUD_WRITER_ROOT, storage: options.storage, eventStore: store });
    let session: PgNativeAsyncSession | undefined;
    let chain: Promise<void> = Promise.resolve();
    const nativeSession = async () =>
      (session ??= await openPgNativeAsyncSession({
        connectionString: options.storage.connectionString,
        ...(options.storage.authorityConnectionString === undefined
          ? {}
          : { authorityConnectionString: options.storage.authorityConnectionString }),
        ...(options.storage.blobStore === undefined ? {} : { blobStore: options.storage.blobStore }),
        requireRuntimeRole: true,
        authoredRoot: resolveHarnessLayout(CLOUD_WRITER_ROOT).authoredRoot,
        scope,
        repoId: options.repoId,
      }));
    return {
      store,
      projection,
      fence,
      writeScope: { tenantId: scope.tenantId, projectId: scope.projectId, writerEpoch: fence.epoch },
      withAppendFence: (operation) => authority.withAppendFence(options.repoId, lease.epoch, lease.holderId, operation),
      native: {
        withFence: async (operation) => {
          const previous = chain;
          let release!: () => void;
          chain = new Promise<void>((resolve) => {
            release = resolve;
          });
          await previous;
          try {
            const current = await nativeSession();
            await current.epoch({
              operation: "begin",
              repoId: options.repoId,
              holderId: lease.holderId,
              epoch: lease.epoch,
              now: new Date().toISOString(),
            });
            let operationFailed = false;
            try {
              return await operation();
            } catch (error) {
              operationFailed = true;
              throw error;
            } finally {
              const endPromise = current.epoch({
                operation: "end",
                repoId: options.repoId,
                holderId: lease.holderId,
                now: new Date().toISOString(),
              });
              if (operationFailed) {
                await Promise.allSettled([endPromise]);
              } else {
                await endPromise;
              }
            }
          } finally {
            release();
          }
        },
        commit: async (bundle: CanonicalWriteBundle) => {
          const current = await nativeSession();
          await current.canonical({
            operation: "append",
            bundle,
            expectedRevision: bundle.preceding?.[0]?.event.workspaceRevision
              ? bundle.preceding[0].event.workspaceRevision - 1
              : bundle.event.workspaceRevision - 1,
            writerFence: fence,
          });
        },
      },
      close: async () => {
        projection.close();
        try {
          await store.drain();
        } finally {
          try {
            await session?.close();
          } finally {
            authority.close();
          }
        }
      },
    };
  } catch (error) {
    authority.close();
    throw error;
  }
}
