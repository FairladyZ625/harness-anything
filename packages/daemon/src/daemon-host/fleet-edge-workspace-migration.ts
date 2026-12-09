import {
  AUTHORITY_CLIENT_ID_FIELD,
  AUTHORITY_CLIENT_SECRET_FIELD,
  AUTHORITY_REALM_FIELD,
} from "./authorization-provider.ts";
import { existsSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";
import { readFleetEdgeConfig, writeFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import { oidcCenterSelections } from "./oidc-center-selection.ts";

/** Relocate only edge-owned paths that were rooted in the old workspace's join layout. */
export function migrateFleetEdgeWorkspace(oldRoot: string, newRoot: string, repoId: string, userRoot?: string): void {
  const sourceRoot = canonicalizeExistingPrefix(oldRoot),
    targetRoot = canonicalizeExistingPrefix(newRoot),
    effectiveUserRoot = userRoot ?? daemonUserRoot();
  if (sourceRoot === targetRoot) return;
  const config = readFleetEdgeConfig(effectiveUserRoot, repoId);
  if (!config) return;
  if (config.repoId !== repoId)
    throw codedError(
      "fleet_edge_config_missing",
      `Workspace ${targetRoot} has no matching fleet-edge.json for repository ${repoId}. Restore the edge config, then retry the root update.`,
    );
  const selection =
    userRoot === undefined
      ? undefined
      : oidcCenterSelections(userRoot, {
          partitionField: AUTHORITY_REALM_FIELD,
          clientField: AUTHORITY_CLIENT_ID_FIELD,
          secretField: AUTHORITY_CLIENT_SECRET_FIELD,
        }).read(sourceRoot, {
          repoId: config.repoId,
          host: config.host,
          port: config.port,
          caPath: config.caPath,
          ...(config.servername ? { servername: config.servername } : {}),
          ...(config.spkiSha256 ? { spkiSha256: config.spkiSha256 } : {}),
        });

  const relocatedCaPath = relocateAbsolutePath(config.caPath, sourceRoot, targetRoot),
    caPath = relocatedCaPath ?? config.caPath,
    oldDefaultViewRoot = `${sourceRoot}-view`,
    newDefaultViewRoot = `${targetRoot}-view`,
    relocatedWorkspaceView = relocateAbsolutePath(config.viewRoot, sourceRoot, targetRoot),
    relocatedDefaultView = relocateAbsolutePath(config.viewRoot, oldDefaultViewRoot, newDefaultViewRoot),
    viewRoot = relocatedWorkspaceView ?? relocatedDefaultView ?? config.viewRoot;

  if (relocatedCaPath !== null && !existsSync(relocatedCaPath))
    throw codedError(
      "fleet_edge_ca_unavailable",
      `The migrated edge CA file is missing at ${caPath}; restore it in the new workspace, then retry the root update.`,
    );
  const moveView = relocatedDefaultView !== null;
  if (moveView) moveDefaultView(oldDefaultViewRoot, newDefaultViewRoot);
  if (relocatedCaPath !== null || viewRoot !== config.viewRoot) {
    try {
      writeFleetEdgeConfig(effectiveUserRoot, repoId, { ...config, caPath, viewRoot });
    } catch (error) {
      if (moveView && existsSync(newDefaultViewRoot) && !existsSync(oldDefaultViewRoot))
        /* @gate-identity state-store/task.replica-view-relocation */ renameSync(
          newDefaultViewRoot,
          oldDefaultViewRoot,
        );
      throw error;
    }
  }
  if (selection !== undefined && userRoot !== undefined)
    oidcCenterSelections(userRoot, {
      partitionField: AUTHORITY_REALM_FIELD,
      clientField: AUTHORITY_CLIENT_ID_FIELD,
      secretField: AUTHORITY_CLIENT_SECRET_FIELD,
    }).write(targetRoot, selection, {
      repoId: config.repoId,
      host: config.host,
      port: config.port,
      caPath,
      ...(config.servername ? { servername: config.servername } : {}),
      ...(config.spkiSha256 ? { spkiSha256: config.spkiSha256 } : {}),
    });
}

function canonicalizeExistingPrefix(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  if (existsSync(resolved)) return realpathSync.native(resolved);
  const pendingSegments: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    pendingSegments.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync.native(current), ...pendingSegments);
}

function relocateAbsolutePath(value: string, sourceRoot: string, targetRoot: string): string | null {
  if (!path.isAbsolute(value)) return null;
  const resolved = canonicalizeExistingPrefix(value),
    canonicalSource = canonicalizeExistingPrefix(sourceRoot),
    relative =
      process.platform === "win32"
        ? path.win32.relative(canonicalSource.toLowerCase(), resolved.toLowerCase())
        : path.relative(canonicalSource, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  if (relative === "") return targetRoot;
  // Preserve original suffix casing from `resolved` when re-rooting under `targetRoot`.
  const suffix = path.relative(canonicalSource, resolved);
  return suffix === "" || suffix === ".." || suffix.startsWith(`..${path.sep}`) || path.isAbsolute(suffix)
    ? path.join(targetRoot, relative)
    : path.join(targetRoot, suffix);
}

function moveDefaultView(source: string, target: string): void {
  const sourceExists = existsSync(source),
    targetExists = existsSync(target);
  if (!sourceExists) return;
  if (targetExists)
    throw codedError(
      "fleet_edge_migration_conflict",
      `Both replica directories exist at ${source} and ${target}; resolve the duplicate mirror data, then retry the root update.`,
    );
  /* @gate-identity state-store/task.replica-view-relocation */ renameSync(source, target);
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
