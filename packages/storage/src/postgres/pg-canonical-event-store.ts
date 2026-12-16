import path from "node:path";
import { readAuthoredNode } from "../authored-node-read.ts";
import { resolvePostgresEventStoreScope } from "../pg/backend.ts";
import {
  createPgTaskQueryReader,
  finishPgReads,
  type PgQueryConnectionOptions,
  type PgTaskQueryReader,
} from "../pg/pg-task-query-reader.ts";
import { canonicalDocumentClaims } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { isTaskEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { resolveHarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import type { CanonicalEventV1 } from "@harness-anything/kernel";
import {
  canonicalEventCut,
  canonicalLedgerCut,
} from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  TaskEventStoreError,
  type CanonicalEventStore,
  type CanonicalCommandOutcome,
  type CanonicalEventAppendReceipt,
  type MaterializationHealth,
  type MaterializationReceipt,
  type MaterializationRequest,
} from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { validateContentRange } from "../content-blob-range.ts";
import type { PostgresStorageBackendConfig } from "../storage-backend.ts";
import type { PostgresTaskEventStoreOptions } from "../store/task-event-store-factory.ts";

export type PgSqlQueryReaderFactory = (
  options: Omit<PgQueryConnectionOptions, "scope"> & {
    readonly storage: PostgresStorageBackendConfig;
    readonly requireRuntimeRole?: boolean;
    readonly epochAuthority?: boolean;
  },
) => PgTaskQueryReader;

export type PgCanonicalEventStoreOptions = PostgresTaskEventStoreOptions & {
  /** Override query reader owner. */
  readonly createReader?: PgSqlQueryReaderFactory;
  /** Only the host mounts an authored tree. Keep the PG writer free of worktree runtime imports. */
  readonly attachWorktreeMaterializer?: typeof import("../worktree-materialization.ts").attachWorktreeMaterializer;
};

/**
 * One handle belongs to the single writer. Its synchronous bridge waits only inside DB SyncRep TX;
 * concurrent reads open independent product reader handles on another thread.
 */
export function makePgCanonicalEventStore(options: PgCanonicalEventStoreOptions): CanonicalEventStore & {
  readonly pruneReplicationLog: (beforeSequence: number) => void;
  readonly readDocumentRetirementRevision: (path: string) => number | null;
} {
  const rootInput = options.rootInput ?? options.rootDir,
    authoredRoot = rootInput === undefined ? undefined : resolveHarnessLayout(rootInput).authoredRoot,
    reader = options.createReader
      ? options.createReader({
          storage: options.storage,
          repoId: options.repoId,
          requireRuntimeRole: true,
          ...(authoredRoot === undefined ? {} : { authoredRoot }),
        })
      : openPostgresOnlyReader({
          storage: options.storage,
          repoId: options.repoId,
          requireRuntimeRole: true,
          ...(authoredRoot === undefined ? {} : { authoredRoot }),
        }),
    execute = reader.executeCanonical,
    head: CanonicalEventStore["readHead"] = () =>
      execute({ operation: "head" }) as ReturnType<CanonicalEventStore["readHead"]>,
    currentCut = () => canonicalLedgerCut(options.repoId, head()),
    readContentBlob: CanonicalEventStore["readContentBlob"] = (sha256) =>
      execute({ operation: "content", sha256 }) as Uint8Array | null,
    readContentBlobRange: CanonicalEventStore["readContentBlobRange"] = (sha256, offset, maxBytes) => {
      validateContentRange(offset, maxBytes);
      return execute({ operation: "content-range", sha256, offset, maxBytes }) as Uint8Array | null;
    },
    readContentBlobSize: CanonicalEventStore["readContentBlobSize"] = (sha256) =>
      execute({ operation: "content-size", sha256 }) as number | null,
    readEvent: CanonicalEventStore["readEvent"] = (value) =>
      execute({ operation: "event", key: "op_id", value }) as CanonicalEventV1 | null,
    writable = () => {
      if (options.mutable === false) throw new TaskEventStoreError("invalid_write_plan", "event reader is read-only");
      // A remote canonical writer commits outside this isolate's reader bridge.
      finishPgReads();
    },
    fence = () => options.writerFence?.() ?? { repoId: options.repoId, holderId: "direct-store", epoch: 1 };
  let acceptedRetired = new Map<string, string>();

  const materializeTree = () => options.storage.materialize !== false;
  const certifyCutOnly = options.storage.nodeTaskMaterializationPolicy === "none";
  const tree = options.attachWorktreeMaterializer?.({
    options,
    rootInput,
    cut: currentCut,
    withProjection: reader.withSession,
    materializeTree,
    readContentBlob,
    writable,
    acceptedRetired: () => acceptedRetired,
    retainRetiredPaths: (settledPaths) => {
      if (!settledPaths) {
        acceptedRetired = new Map();
        return;
      }
      const settled = new Set(settledPaths);
      acceptedRetired = new Map([...acceptedRetired].filter(([logical]) => !settled.has(logical)));
    },
  });

  const emptyHealth = (): MaterializationHealth => {
    const revision = head()?.revision ?? 0;
    return {
      state: "ok",
      lastCheckpointRevision: revision,
      lastCheckpointAt: null,
      pendingWalEvents: 0,
    };
  };

  return {
    canonicalRef: "postgres:canonical",
    read: () => execute({ operation: "stream" }) as ReturnType<CanonicalEventStore["read"]>,
    readHead: head,
    currentCut,
    currentCommit: () => null,
    publication: (event) => ({ commitSha: null, cut: canonicalEventCut(options.repoId, event) }),
    readEvent,
    readEventAtRevision: (value) => execute({ operation: "event", key: "revision", value }) as CanonicalEventV1 | null,
    readEventById: (value) => execute({ operation: "event", key: "event_id", value }) as CanonicalEventV1 | null,
    readDocumentRetirementRevision: (path) =>
      execute({ operation: "document-retirement-revision", path }) as number | null,
    queryEvents: (query) => execute({ operation: "events", query }) as readonly CanonicalEventV1[],
    readEntityDeclarations: (query) =>
      execute({ operation: "entity-declarations", query }) as ReturnType<
        NonNullable<CanonicalEventStore["readEntityDeclarations"]>
      >,
    readTaskEvent: (opId) => {
      const event = readEvent(opId);
      return event && isTaskEvent(event) ? event : null;
    },
    readCommandOutcome: (opId) => execute({ operation: "outcome", opId }) as CanonicalCommandOutcome | null,
    ledgerMetadata: () => ({
      repoId: options.repoId,
      generation: 3,
      revision: head()?.revision ?? 0,
      storage: "postgres" as const,
    }),
    followerStatus: () =>
      tree?.followerStatus() ?? {
        worktree: { status: "pending", cut: null, commitSha: null, reason: "Worktree is host-managed" },
      },
    readBatch: (cursor, maxItems) =>
      execute({ operation: "batch", cursor, maxItems }) as ReturnType<CanonicalEventStore["readBatch"]>,
    readEventWindow: (query) =>
      execute({ operation: "window", query }) as ReturnType<NonNullable<CanonicalEventStore["readEventWindow"]>>,
    readContentBlob,
    readContentBlobRange,
    readContentBlobSize,
    readAttachMigrationScanWatermarks: () =>
      new Map(execute({ operation: "attach-migration-watermarks" }) as readonly (readonly [string, number])[]),
    recordAttachMigrationScanWatermarks: (watermarks) => {
      writable();
      const record = () => {
        execute({ operation: "record-attach-migration-watermarks", watermarks });
      };
      if (options.withAppendFence) options.withAppendFence(record);
      else record();
    },
    layout: () => "sharded-sha256-2/v1",
    append: (bundle) => {
      writable();
      const appendAuthoredRoot = rootInput === undefined ? null : resolveHarnessLayout(rootInput).authoredRoot,
        acceptedClaims = new Map<string, string>();
      if (tree && materializeTree() && appendAuthoredRoot !== null)
        for (const member of [...(bundle.preceding ?? []), bundle])
          for (const claim of canonicalDocumentClaims(member.event)) {
            const node = readAuthoredNode(path.join(appendAuthoredRoot, ...claim.path.split("/")));
            if (node?.isFile && node.sha256 === claim.sha256) acceptedClaims.set(claim.path, claim.sha256);
          }
      const receipt = options.canonicalWriter
        ? options.canonicalWriter.append(bundle)
        : (execute({
            operation: "append",
            bundle,
            expectedRevision: bundle.preceding?.[0]?.event.workspaceRevision
              ? bundle.preceding[0].event.workspaceRevision - 1
              : bundle.event.workspaceRevision - 1,
            writerFence: fence(),
          }) as CanonicalEventAppendReceipt);
      for (const [logical, digest] of acceptedClaims) acceptedRetired.set(logical, digest);
      // Disabled authored trees have no files to settle. The explicit no-tree policy
      // still certifies the cut, and explicit settlement still checks the writer fence.
      if (materializeTree() || certifyCutOnly) void tree?.request();
      return receipt;
    },
    appendRejection: (rejection) => {
      writable();
      if (options.canonicalWriter) return options.canonicalWriter.appendRejection(rejection);
      return execute({
        operation: "reject",
        rejection,
        expectedRevision: head()?.revision ?? 0,
        writerFence: fence(),
      }) as CanonicalCommandOutcome;
    },
    materialize: (request?: MaterializationRequest): MaterializationReceipt =>
      tree?.materialize(request) ?? {
        status: request?.preview ? "planned" : "visible",
        commitSha: null,
        settlements: [],
        conflicts: [],
      },
    materializationHealth: () => tree?.materializationHealth() ?? emptyHealth(),
    settlePendingMaterialization: async () => {
      await tree?.settlePendingMaterialization();
    },
    drain: async () => {
      await tree?.drain();
      reader.close();
    },
    pruneReplicationLog: (beforeSequence) => {
      writable();
      if (options.canonicalWriter) options.canonicalWriter.pruneReplicationLog(beforeSequence);
      else execute({ operation: "prune", beforeSequence, writerFence: fence() });
    },
  };
}

function openPostgresOnlyReader(
  options: Omit<PgQueryConnectionOptions, "scope"> & {
    readonly storage: PostgresStorageBackendConfig;
    readonly requireRuntimeRole?: boolean;
    readonly epochAuthority?: boolean;
  },
): PgTaskQueryReader {
  const { storage, requireRuntimeRole, epochAuthority, ...connection } = options;
  return createPgTaskQueryReader({
    ...connection,
    scope: resolvePostgresEventStoreScope(storage.scope),
    connectionString: storage.connectionString,
    authorityConnectionString: epochAuthority ? storage.authorityConnectionString : undefined,
    blobStore: storage.blobStore,
    requireRuntimeRole,
  });
}
