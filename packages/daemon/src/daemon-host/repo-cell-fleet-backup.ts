import {
  assertWriterEpochFenceDescriptor,
  configureWriterEpochStorage,
  fleetReadSource,
  startBaseBackup,
  type DaemonStorageConfig,
} from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import type { RepoCell, RepoCellApiContext, RepoCellFleetBackupInput } from "./repo-cell-types.ts";

/** The backup worker pins a matching read-only pair. Neither worker startup nor archiving needs a writer turn. */
export async function readFleetBackup(
  input: { readonly rootDir: string; readonly repoId: string; readonly storage?: DaemonStorageConfig },
  request: RepoCellFleetBackupInput,
  signal?: AbortSignal,
  projectionPath?: string,
) {
  signal?.throwIfAborted();
  const { writerEpochFence, ...options } = request;
  configureWriterEpochStorage(writerEpochFence, input.storage);
  assertWriterEpochFenceDescriptor(writerEpochFence);
  const source = fleetReadSource(input.rootDir, input.storage);
  const backup = await startBaseBackup(
    source.storage
      ? { ...options, repoId: input.repoId, storage: source.storage }
      : {
          ...options,
          expectedRepoId: input.repoId,
          ledgerPath: source.ledgerPath,
          projectionPath: projectionPath ?? defaultLifecycleTaskProjectionPath(input.rootDir),
        },
    signal,
  );
  const archive = await backup.complete;
  assertWriterEpochFenceDescriptor(writerEpochFence);
  return archive;
}

export function makeRepoCellFleetBackup(
  cell: Pick<RepoCellApiContext, "rootDir" | "input" | "state" | "latched" | "cellCodedError" | "projection">,
  storage?: DaemonStorageConfig,
): NonNullable<RepoCell["fleetBackup"]> {
  return async (request, signal) => {
    if (cell.state !== "attached") throw cell.cellCodedError("repo_unavailable", cell.latched());
    return readFleetBackup(
      { rootDir: cell.rootDir, repoId: cell.input.repoId, storage },
      request,
      signal,
      cell.projection.path,
    );
  };
}
