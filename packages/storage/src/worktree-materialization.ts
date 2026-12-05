import path from "node:path";
import { resolveHarnessLayout, type TaskProjectionReader } from "@harness-anything/kernel";
import type { HarnessLayoutInput } from "@harness-anything/kernel/internal/layout/index.ts";
import {
  TaskEventStoreError,
  type CanonicalEventStore,
  type CanonicalFollowerFacet,
  type MaterializationRequest,
} from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { applyCanonicalTree } from "./canonical-tree-materialization.ts";
import { projectedDocumentMode } from "./document-node-kind.ts";
import { readNodeMaterializationDocuments, requireTaskMaterializationMetadata } from "./storage-backend.ts";
import { createDurableFollowerPublisher } from "./store/durable-follower-publisher.ts";
import { restoreCanonicalDocumentSelection } from "./store/sqlite-task-event-materialize.ts";
import type { SqliteTaskEventStoreOptions } from "./store/sqlite-task-event-store.ts";

interface WorktreeContext {
  readonly options: Pick<
    SqliteTaskEventStoreOptions,
    "killpoint" | "withFollowerFence" | "onMaterializationHealthChange" | "mutable"
  > & {
    readonly storage?: Pick<NonNullable<SqliteTaskEventStoreOptions["storage"]>, "nodeTaskMaterializationPolicy">;
  };
  readonly cut: CanonicalEventStore["currentCut"];
  readonly rootInput?: HarnessLayoutInput;
  readonly withProjection: TaskProjectionReader["withSession"];
  readonly readContentBlob: CanonicalEventStore["readContentBlob"];
  readonly writable: () => void;
  readonly materializeTree: () => boolean;
  readonly acceptedRetired: () => ReadonlyMap<string, string>;
  readonly retainRetiredPaths: (paths?: readonly string[]) => void;
}

export function createWorktreeSettlement(context: WorktreeContext) {
  const { options, rootInput, readContentBlob } = context;
  let worktree: CanonicalFollowerFacet = { status: "pending", cut: null, commitSha: null };

  const prepare = (request?: MaterializationRequest, publishGit = false) => {
    context.writable();
    const cut = context.cut(),
      materializeTree = context.materializeTree();
    if (options.storage?.nodeTaskMaterializationPolicy === "none" && request === undefined) {
      context.retainRetiredPaths();
      worktree = { status: "verified", cut, commitSha: null, conflicts: [] };
      return {
        skippedByPolicy: true,
        done: { status: "visible", commitSha: null, settlements: [], conflicts: [] } as ReturnType<
          CanonicalEventStore["materialize"]
        >,
      };
    }
    if (!materializeTree && request)
      throw new TaskEventStoreError("materialization_failed", "Authored tree materialization is disabled");
    if (rootInput === undefined) {
      if (request)
        throw new TaskEventStoreError("materialization_failed", "No authored tree is configured for this repository");
      return {
        done: { status: "visible", commitSha: null, settlements: [], conflicts: [] } as ReturnType<
          CanonicalEventStore["materialize"]
        >,
      };
    }
    const preserveExistingOnly =
      request?.reconcileNodePolicy && options.storage?.nodeTaskMaterializationPolicy === "none";
    const requirePreviousPaths = (paths: readonly string[]) => {
      if (preserveExistingOnly) {
        const prior = new Set(paths);
        for (const entryPath of entries.keys()) if (!prior.has(entryPath)) entries.delete(entryPath);
      }
      if (paths.some((entryPath) => entryPath.startsWith("tasks/task_") && entryPath.split("/").length > 2))
        context.withProjection((q) => requireTaskMaterializationMetadata(q, paths));
    };
    const layout = resolveHarnessLayout(rootInput),
      documents =
        materializeTree || publishGit
          ? context.withProjection((q) =>
              readNodeMaterializationDocuments(
                q,
                preserveExistingOnly ? "in_flight" : (options.storage?.nodeTaskMaterializationPolicy ?? "include_done"),
                request?.paths,
              ),
            )
          : [],
      entries = new Map(documents.map((doc) => [doc.path, { sha256: doc.blobSha256, mediaType: doc.mediaType }])),
      restored =
        request?.paths && !request.preview
          ? restoreCanonicalDocumentSelection({
              ledger: { rootDir: layout.authoredRoot, authoredRoot: layout.authoredRoot, authoredPrefix: "" },
              layout,
              headDigest: cut.headDigest,
              paths: request.paths,
              canonical: new Map(
                documents
                  .filter((doc) => request.paths!.includes(doc.path))
                  .map((doc) => [
                    doc.path,
                    {
                      target: doc.path,
                      mode: projectedDocumentMode(doc.mediaType),
                      body: readContentBlob(doc.blobSha256)!,
                    },
                  ]),
              ),
              killpoint: options.killpoint,
              withFence: options.withFollowerFence,
            })
          : null,
      result = materializeTree
        ? applyCanonicalTree({
            layout,
            markerPath: path.join(layout.localRoot, "fleet-materialized.json"),
            requirePreviousPaths,
            generation: 3,
            revision: cut.revision,
            entries,
            preview: request?.preview,
            selectedPaths: request?.preview ? undefined : request?.paths,
            acceptedRetired: new Map(context.acceptedRetired()),
            readHistoricalDocument: (logical) =>
              context.withProjection((q) => q.readDocumentHistory?.(logical)?.document ?? null),
            readContent: (logical) => readContentBlob(entries.get(logical)!.sha256),
            withFence: options.withFollowerFence,
          })
        : { settlements: [], dirtyPaths: [] };
    if (materializeTree && !request?.preview) {
      context.retainRetiredPaths(request?.paths);
    }
    if (request?.preview)
      return {
        done: {
          status: "planned",
          commitSha: null,
          settlements: result.settlements,
          conflicts: result.dirtyPaths,
        } as ReturnType<CanonicalEventStore["materialize"]>,
      };
    const conflicts = [
      ...new Set([
        ...result.dirtyPaths,
        ...(restored?.conflicts ?? []),
        ...(request?.paths ? (worktree.conflicts ?? []).filter((logical) => !request.paths!.includes(logical)) : []),
      ]),
    ];
    worktree = materializeTree
      ? {
          status: conflicts.length === 0 ? "verified" : "pending",
          cut,
          commitSha: null,
          conflicts,
        }
      : { status: "pending", cut: null, commitSha: null, reason: "Authored tree materialization is disabled" };
    return {
      cut,
      materializeTree,
      documents: preserveExistingOnly ? documents.filter(({ path: docPath }) => entries.has(docPath)) : documents,
      requirePreviousPaths,
      settlements: restored?.settlements ?? result.settlements,
      conflicts: restored?.conflicts ?? result.dirtyPaths,
    };
  };

  return {
    prepare,
    status: () => worktree,
    markUnconfirmed: (error: unknown) => {
      if (error instanceof Error && error.message === "sync_replication_unconfirmed")
        worktree = { ...worktree, status: "pending", reason: error.message };
    },
  };
}

/** A fleet node settles only the authored view at the accepted database cut. */
export function attachWorktreeMaterializer(context: WorktreeContext) {
  const tree = createWorktreeSettlement(context);
  const publisher = createDurableFollowerPublisher({
    publish: (request) => {
      try {
        const prepared = tree.prepare(request);
        if ("done" in prepared) return prepared.done!;
        return { status: "visible", commitSha: null, settlements: prepared.settlements, conflicts: prepared.conflicts };
      } catch (error) {
        tree.markUnconfirmed(error);
        throw error;
      }
    },
    revision: () => context.cut().revision,
    checkpoint: () =>
      context.materializeTree() && context.rootInput !== undefined
        ? (tree.status().cut?.revision ?? 0)
        : context.cut().revision,
    withFence: context.options.withFollowerFence,
    onHealthChange: context.options.onMaterializationHealthChange,
  });
  if (context.options.mutable !== false) void publisher.request();
  return {
    currentCommit: () => null,
    followerStatus: () => ({ worktree: tree.status() }),
    materialize: publisher.publish,
    materializationHealth: publisher.health,
    request: publisher.request,
    settlePendingMaterialization: publisher.request,
    drain: publisher.drain,
  };
}
