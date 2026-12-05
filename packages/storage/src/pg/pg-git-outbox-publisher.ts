import { type PublicationWrite } from "@harness-anything/kernel";
import { ledgerCommitSha } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  type CanonicalEventStore,
  type CanonicalFollowerFacet,
} from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { createWorktreeSettlement } from "../worktree-materialization.ts";
import { projectedDocumentMode, documentNodeKind } from "../document-node-kind.ts";
import type { PgGitFollowerHandle, PgGitFollowerMountContext } from "../postgres/pg-canonical-event-store.ts";
import { createDurableFollowerPublisher } from "../store/durable-follower-publisher.ts";
import { ledgerAuthoredPath, ledgerGitPath, resolveLedgerGitLayout } from "../store/ledger-git-layout.ts";
import {
  alignFollowerIndex,
  alignFollowerIndexAsync,
  localGitObjectRefStore,
  localGitObjectRefStoreAsync,
  localGitWorktreeSettlement,
} from "../store/local-version-control-system.ts";
import type { FollowerIndexCut } from "../store/git-follower-index.ts";
import { projectionManagedPath } from "../store/sqlite-task-event-materialize.ts";
import {
  certifiedFollowerRevisionFromManifest,
  followerFilesFromDocumentHeads,
  FOLLOWER_MANIFEST_PATH,
} from "../store/sqlite-task-event-publication.ts";
import {
  finalizeRefs,
  finalizeRefsAsync,
  publishFollowerCut,
  publishFollowerCutAsync,
} from "../store/task-event-store-git-refs.ts";

/** Attach host/legacy Git follower and authored worktree materialization to a PG/PGlite canonical store. */
export function attachPgGitFollower(context: PgGitFollowerMountContext): PgGitFollowerHandle {
  const { options, rootInput, reader, head, readContentBlob, checkpointSource } = context;
  const tree = createWorktreeSettlement({
    ...context,
    cut: () => canonicalLedgerCut(options.repoId, head()),
    withProjection: reader.withSession,
    materializeTree: () => options.storage.materialize !== false,
  });
  let git: CanonicalFollowerFacet = {
    status: "pending",
    cut: null,
    commitSha: null,
    reason: "Git follower is not configured",
  };
  const prepareConfirmedFollower = (request?: Parameters<CanonicalEventStore["materialize"]>[0]) => {
    const prepared = tree.prepare(request, !!options.storage.gitFollower);
    if ("done" in prepared && prepared.done?.status === "planned" && git.commitSha)
      prepared.done = { ...prepared.done, commitSha: ledgerCommitSha(options.repoId, git.commitSha) };
    if (prepared.skippedByPolicy)
      git = { status: "pending", cut: tree.status().cut, commitSha: null, reason: "Skipped by node policy" };
    return prepared;
  };

  const knownDocumentPaths = (paths: readonly string[]) => {
    const known = new Set<string>(),
      size = storageReadPolicy.defaultValue.pageSizes.standard;
    for (let offset = 0; offset < paths.length; offset += size)
      for (const docPath of reader.executeCanonical({
        operation: "document-paths",
        paths: paths.slice(offset, offset + size),
      }) as readonly string[])
        known.add(docPath);
    return known;
  };

  const buildPgReceipt = (
    settlements: ReturnType<CanonicalEventStore["materialize"]>["settlements"],
    conflicts: readonly string[],
  ): ReturnType<CanonicalEventStore["materialize"]> => ({
    status: "visible",
    commitSha: git.commitSha ? ledgerCommitSha(options.repoId, git.commitSha) : null,
    settlements,
    conflicts,
  });

  const finalizePgWorktreeManifest = (
    ledger: ReturnType<typeof resolveLedgerGitLayout>,
    commit: string,
    cut: ReturnType<typeof canonicalLedgerCut>,
    files: readonly (PublicationWrite | { readonly delete: string })[],
    materializeTree: boolean,
  ) => {
    git = { status: "verified", cut, commitSha: commit };
    if (materializeTree)
      localGitWorktreeSettlement.visible(ledger.rootDir, [files.at(-1)! as PublicationWrite], {
        withFence: options.withFollowerFence,
      });
  };

  const indexCut = (
    ledger: ReturnType<typeof resolveLedgerGitLayout>,
    authoredRef: string,
    parent: string,
    commit: string,
    previous: string | null,
    files: readonly (PublicationWrite | { readonly delete: string })[],
  ): FollowerIndexCut => ({
    repoRoot: ledger.rootDir,
    authoredRef,
    authoredPrefix: ledger.authoredPrefix,
    head: commit,
    previous,
    ...(commit === parent ? { visibility: files } : {}),
    ...(git.commitSha === null
      ? {
          ownedDocuments: (targets) =>
            new Set(
              [...knownDocumentPaths(targets.map((target) => ledgerAuthoredPath(ledger, target)))].map((logical) =>
                ledgerGitPath(ledger, logical),
              ),
            ),
        }
      : {}),
  });

  const publishConfirmedFollower = (
    request?: Parameters<CanonicalEventStore["materialize"]>[0],
  ): ReturnType<CanonicalEventStore["materialize"]> => {
    const prepared = prepareConfirmedFollower(request);
    if ("done" in prepared) return prepared.done!;
    if (options.storage.gitFollower && prepared.cut.revision > 0 && rootInput !== undefined) {
      const ledger = resolveLedgerGitLayout(rootInput),
        authoredRef = `refs/heads/${options.storage.gitFollower.branch}`,
        parent = localGitObjectRefStore.resolveCommit(ledger.rootDir, authoredRef),
        checkpoint =
          git.commitSha === parent && git.cut
            ? git.cut.revision
            : certifiedFollowerRevisionFromManifest(
                localGitObjectRefStore.readPath(ledger.rootDir, parent, ledgerGitPath(ledger, FOLLOWER_MANIFEST_PATH)),
                checkpointSource,
              ),
        previousTree = localGitObjectRefStore
          .listTree(ledger.rootDir, parent, [ledgerGitPath(ledger, "").replace(/\/$/u, "") || "."])
          .map(({ target }) => ({ target, logical: ledgerAuthoredPath(ledger, target) })),
        files = followerFilesFromTree({
          ledger,
          documents: prepared.documents,
          previous: previousTree,
          readContent: readContentBlob,
          requirePreviousPaths: prepared.requirePreviousPaths,
          knownDocumentPaths,
          cut: prepared.cut,
        }),
        commit = publishFollowerCut(ledger.rootDir, authoredRef, parent, checkpoint, prepared.cut, files, {
          killpoint: options.killpoint,
          withFence: options.withFollowerFence,
        });
      if (prepared.materializeTree) {
        const previous =
          commit !== parent
            ? parent
            : git.commitSha !== null &&
                git.commitSha !== commit &&
                localGitObjectRefStore.hasCommit(ledger.rootDir, git.commitSha)
              ? git.commitSha
              : null;
        alignFollowerIndex(indexCut(ledger, authoredRef, parent, commit, previous, files), options.withFollowerFence);
      }
      finalizePgWorktreeManifest(ledger, commit, prepared.cut, files, prepared.materializeTree);
    }
    return buildPgReceipt(prepared.settlements, prepared.conflicts);
  };

  const runFinalizeRefsAsync = async (refUpdate: {
    readonly repoRoot: string;
    readonly authoredRef: string;
    readonly commit: string;
    readonly previous: string;
    readonly temporaryRef: string;
  }): Promise<void> => {
    if (options.withFollowerFenceAsync) {
      await options.withFollowerFenceAsync(() =>
        finalizeRefsAsync(
          refUpdate.repoRoot,
          refUpdate.authoredRef,
          refUpdate.commit,
          refUpdate.previous,
          refUpdate.temporaryRef,
        ),
      );
      return;
    }
    if (options.withFollowerFence) {
      options.withFollowerFence(() =>
        finalizeRefs(
          refUpdate.repoRoot,
          refUpdate.authoredRef,
          refUpdate.commit,
          refUpdate.previous,
          refUpdate.temporaryRef,
        ),
      );
      return;
    }
    await finalizeRefsAsync(
      refUpdate.repoRoot,
      refUpdate.authoredRef,
      refUpdate.commit,
      refUpdate.previous,
      refUpdate.temporaryRef,
    );
  };

  const publishConfirmedFollowerAsync = async (
    request?: Parameters<CanonicalEventStore["materialize"]>[0],
  ): Promise<ReturnType<CanonicalEventStore["materialize"]>> => {
    const prepared = prepareConfirmedFollower(request);
    if ("done" in prepared) return prepared.done!;
    if (options.storage.gitFollower && prepared.cut.revision > 0 && rootInput !== undefined) {
      const ledger = resolveLedgerGitLayout(rootInput),
        authoredRef = `refs/heads/${options.storage.gitFollower.branch}`,
        parent = await localGitObjectRefStoreAsync.resolveCommit(ledger.rootDir, authoredRef),
        checkpoint =
          git.commitSha === parent && git.cut
            ? git.cut.revision
            : certifiedFollowerRevisionFromManifest(
                await localGitObjectRefStoreAsync.readPath(
                  ledger.rootDir,
                  parent,
                  ledgerGitPath(ledger, FOLLOWER_MANIFEST_PATH),
                ),
                checkpointSource,
              ),
        previousTree = (
          await localGitObjectRefStoreAsync.listTree(ledger.rootDir, parent, [
            ledgerGitPath(ledger, "").replace(/\/$/u, "") || ".",
          ])
        ).map(({ target }) => ({ target, logical: ledgerAuthoredPath(ledger, target) })),
        files = followerFilesFromTree({
          ledger,
          documents: prepared.documents,
          previous: previousTree,
          readContent: readContentBlob,
          requirePreviousPaths: prepared.requirePreviousPaths,
          knownDocumentPaths,
          cut: prepared.cut,
        }),
        commit = await publishFollowerCutAsync(ledger.rootDir, authoredRef, parent, checkpoint, prepared.cut, files, {
          killpoint: options.killpoint,
          finalizeRefs: runFinalizeRefsAsync,
        });
      if (prepared.materializeTree) {
        const previous =
          commit !== parent
            ? parent
            : git.commitSha !== null &&
                git.commitSha !== commit &&
                (await localGitObjectRefStoreAsync.hasCommit(ledger.rootDir, git.commitSha))
              ? git.commitSha
              : null;
        await alignFollowerIndexAsync(
          indexCut(ledger, authoredRef, parent, commit, previous, files),
          options.withFollowerFence,
          options.withFollowerFenceAsync,
        );
      }
      finalizePgWorktreeManifest(ledger, commit, prepared.cut, files, prepared.materializeTree);
    }
    return buildPgReceipt(prepared.settlements, prepared.conflicts);
  };

  const markReplicationUnconfirmed = (error: unknown): void => {
    if (error instanceof Error && error.message === "sync_replication_unconfirmed") {
      tree.markUnconfirmed(error);
      git = { ...git, status: "pending", reason: error.message };
    }
  };

  const publishFollower: typeof publishConfirmedFollower = (request) => {
    try {
      return publishConfirmedFollower(request);
    } catch (error) {
      markReplicationUnconfirmed(error);
      throw error;
    }
  };

  const publishFollowerAsync: typeof publishConfirmedFollowerAsync = async (request) => {
    try {
      return await publishConfirmedFollowerAsync(request);
    } catch (error) {
      markReplicationUnconfirmed(error);
      throw error;
    }
  };

  const publisher = createDurableFollowerPublisher({
    publish: publishFollower,
    publishAsync: publishFollowerAsync,
    withFence: options.withFollowerFence,
    revision: () => head()?.revision ?? 0,
    checkpoint: () =>
      Math.min(
        options.storage.materialize === false ? Infinity : (tree.status().cut?.revision ?? 0),
        options.storage.gitFollower ? (git.cut?.revision ?? 0) : (head()?.revision ?? 0),
      ),
    onHealthChange: options.onMaterializationHealthChange,
  });
  if (options.mutable !== false) void publisher.request();

  return {
    currentCommit: () => (git.commitSha ? ledgerCommitSha(options.repoId, git.commitSha) : null),
    followerStatus: () => ({ git, worktree: tree.status() }),
    materialize: publisher.publish,
    materializationHealth: publisher.health,
    settlePendingMaterialization: async (_context: string) => {
      await publisher.request();
    },
    request: () => {
      void publisher.request();
    },
    drain: publisher.drain,
  };
}

/** Build the local Git follower from the policy-filtered projection and retain event retirements for other paths. */
function followerFilesFromTree(input: {
  readonly ledger: ReturnType<typeof resolveLedgerGitLayout>;
  readonly documents: readonly {
    readonly path: string;
    readonly blobSha256: string;
    readonly size: number;
    readonly mediaType: string;
  }[];
  readonly previous: readonly { readonly target: string; readonly logical: string }[];
  readonly readContent: (sha256: string) => Uint8Array | null;
  readonly cut: ReturnType<typeof canonicalLedgerCut>;
  readonly requirePreviousPaths?: (paths: readonly string[]) => void;
  readonly knownDocumentPaths: (paths: readonly string[]) => ReadonlySet<string>;
}): readonly (PublicationWrite | { readonly delete: string })[] {
  const projected = followerFilesFromDocumentHeads(
      input.ledger,
      input.documents.map((document) => ({
        path: document.path,
        sha256: document.blobSha256,
        size: document.size,
        nodeKind: documentNodeKind(projectedDocumentMode(document.mediaType)),
      })),
      input.readContent,
      input.cut,
      3,
    ),
    projectedLogical = new Set(input.documents.map(({ path: documentPath }) => documentPath)),
    known = input.knownDocumentPaths(input.previous.map(({ logical }) => logical)),
    owned = input.previous.filter(({ logical }) => known.has(logical));
  input.requirePreviousPaths?.(owned.map(({ logical }) => logical));
  const staleManaged = owned
    .filter(({ logical }) => projectionManagedPath(logical) && !projectedLogical.has(logical))
    .map(({ target }) => ({ delete: target }));
  return [...projected, ...staleManaged];
}
