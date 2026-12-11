import { readdirSync } from "node:fs";
import path from "node:path";

/** `randomUUID()` directory under the receiver staging root, not a snapshot or generation folder. */
const INTERRUPTED_OBJECT_STAGING_DIR_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-objects$/u;

export function isInterruptedObjectStagingName(name: string): boolean {
  return INTERRUPTED_OBJECT_STAGING_DIR_NAME.test(name);
}

/**
 * Earlier `staging/<uuid>-objects` directories left by a disconnect.
 * The active receiver directory is excluded so a scan cannot link a file onto itself.
 * Published objects are `aa/<62 hex>`; `.tmp-*` and `.part` names are not roots and are never reused.
 */
export function interruptedStagingObjectRoots(stagingDir: string, activeDir?: string): readonly string[] {
  let entries;
  try {
    entries = readdirSync(stagingDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const active = activeDir ? path.resolve(activeDir) : null;
  const roots: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isInterruptedObjectStagingName(entry.name)) continue;
    const full = path.resolve(stagingDir, entry.name);
    if (active !== null && full === active) continue;
    roots.push(full);
  }
  return roots;
}
