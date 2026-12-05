import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { readDaemonRegistry } from "@harness-anything/kernel/daemon-registry";
import { BASE_BACKUP_ARCHIVE_ROOT } from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath, makeTaskProjectionReader } from "@harness-anything/storage/projection";

function normalizeExistingPath(targetPath) {
  return existsSync(targetPath) ? realpathSync(targetPath) : path.resolve(targetPath);
}

function resolveRemoteEdgeProjectionTarget(canonicalRoot, userRoot, expectedRepoId, createError) {
  const edgeConfigPath = path.join(userRoot, "fleet", "edge", expectedRepoId, "fleet-edge.json");
  if (!existsSync(edgeConfigPath)) {
    throw createError(`remote-edge workspace ${canonicalRoot} is missing ${edgeConfigPath}`, "projection_not_found");
  }
  let parsed;
  try {
    // Read only structural locator fields (schema, repoId, nodeId, viewRoot); never read credentials.
    parsed = JSON.parse(readFileSync(edgeConfigPath, "utf8"));
  } catch {
    throw createError(`fleet-edge.json at ${edgeConfigPath} is unreadable JSON`, "projection_not_found");
  }
  const repoId = typeof parsed?.repoId === "string" && parsed.repoId.length > 0 ? parsed.repoId : null;
  const nodeId = typeof parsed?.nodeId === "string" && parsed.nodeId.length > 0 ? parsed.nodeId : null;
  const viewRootRel = typeof parsed?.viewRoot === "string" && parsed.viewRoot.length > 0 ? parsed.viewRoot : null;
  if (parsed?.schema !== "fleet-edge-config/v1" || repoId !== expectedRepoId || !nodeId || !viewRootRel) {
    throw createError(
      `fleet-edge.json at ${edgeConfigPath} is not a valid fleet-edge-config/v1 for ${expectedRepoId}`,
      "projection_not_found",
    );
  }
  const viewDir = path.join(path.resolve(canonicalRoot, viewRootRel), "repos", repoId, "views", nodeId);
  const pointerPath = path.join(viewDir, "current.json");
  if (!existsSync(pointerPath)) {
    throw createError(
      `remote-edge workspace ${canonicalRoot} has no published replica generation at ${pointerPath}; run ha daemon fleet edge sync first`,
      "projection_not_found",
    );
  }
  let pointer;
  try {
    pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  } catch {
    throw createError(`replica pointer at ${pointerPath} is unreadable JSON`, "projection_not_found");
  }
  const generationId = typeof pointer?.id === "string" && /^[A-Za-z0-9-]+$/u.test(pointer.id) ? pointer.id : null;
  const schema = pointer?.metadata?.schema;
  const validSchema = schema === undefined || schema === "fleet-basebackup/v3" || schema === "fleet-basebackup/v4";
  if (!generationId || !validSchema) {
    throw createError(`replica pointer at ${pointerPath} does not name a valid generation id`, "projection_not_found");
  }
  const generationRoot = path.join(viewDir, "generations", generationId);
  const projectionPath = path.join(generationRoot, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite");
  if (!existsSync(projectionPath)) {
    throw createError(`remote-edge replica projection not found at ${projectionPath}`, "projection_not_found");
  }
  return { rootDir: generationRoot, projectionPath };
}

/**
 * Single read-only projection locator for offline `tools/retro` readers (`dec_DD232DD28712672DE20E7D19DE/CH3`).
 * When `canonicalRoot` is registered as `remote-edge`, always read its live replica generation and fail closed
 * instead of falling back to any pre-migration `.harness/cache/task.sqlite`.
 */
export function resolveRetroProjectionTarget(canonicalRoot, explicitProjectionPath, createError) {
  if (explicitProjectionPath) {
    const resolved = path.resolve(explicitProjectionPath);
    if (!existsSync(resolved)) {
      throw createError(`Projection file not found: ${resolved}`, "projection_not_found");
    }
    return { rootDir: canonicalRoot, projectionPath: resolved };
  }
  const userRoot = process.env.HARNESS_DAEMON_USER_ROOT || path.join(os.homedir(), ".harness");
  const normalizedTarget = normalizeExistingPath(canonicalRoot);
  const edgeRepo = readDaemonRegistry({ userRoot }).repos.find(
    (entry) =>
      entry.mode === "remote-edge" &&
      entry.canonicalRoot !== null &&
      normalizeExistingPath(entry.canonicalRoot) === normalizedTarget,
  );
  if (edgeRepo) {
    return resolveRemoteEdgeProjectionTarget(canonicalRoot, userRoot, edgeRepo.repoId, createError);
  }
  const localPath = defaultLifecycleTaskProjectionPath(canonicalRoot);
  if (existsSync(localPath)) {
    const reader = makeTaskProjectionReader({ rootDir: canonicalRoot, projectionPath: localPath });
    try {
      if (reader.withSession((queries) => queries.readCut().watermark) > 0) {
        return { rootDir: canonicalRoot, projectionPath: localPath };
      }
    } catch {
      return null;
    } finally {
      reader.close();
    }
  }
  return null;
}
