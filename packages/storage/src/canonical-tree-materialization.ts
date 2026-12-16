import path from "node:path";
import type { HarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import { decisionDirectoryFiles, decisionDirectoryRetirements } from "./store/decision-directory-settlement.ts";
import { localGitWorktreeSettlement } from "./store/local-version-control-system.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, type Stats } from "node:fs";
import {
  documentPath,
  isRouteOwnedReadOnlyProjection,
  resolveDocRoute,
  sha256Bytes,
  type MaterializationSettlement,
} from "@harness-anything/kernel";
import type { NodeTaskMaterializationPolicy } from "@harness-anything/kernel/internal/domain/task-wip-policy.ts";
import {
  writeFileDurably,
  writeSymbolicLinkDurably,
  removeFileDurably,
  syncDirectory,
  type WriteFence,
} from "./durable-file.ts";
import { projectedDocumentMode } from "./document-node-kind.ts";

export interface DegradedSymbolicLinkDiagnostic {
  readonly path: string;
  readonly target: string;
  readonly code: "EPERM";
}

type MaterializedFileStat = readonly [size: number, mtimeMs: number, ctimeMs: number];
type CanonicalTreeEntry = { readonly sha256: string; readonly mediaType: string };

const STAT_RACY_WINDOW_MS = 2_000;

const PARENT_DIR_OK = 1;
const PARENT_DIR_MISSING = 2;
const PARENT_DIR_NON_DIR = 3;

// Check parents from the root down so a local link never redirects a descendant operation.
// A per-pass parentDirCache deduplicates repeated parent lstatSync calls across large trees
// (e.g. 171k files) while invalidating on every filesystem mutation so symlink refusals stay exact.
function treeTarget(root: string, logical: string, parentDirCache?: Map<string, number | undefined>): string | null {
  const parts = logical.split("/");
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    let cached = parentDirCache?.get(parent);
    if (cached === undefined) {
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      cached = stat === undefined ? PARENT_DIR_MISSING : stat.isDirectory() ? PARENT_DIR_OK : PARENT_DIR_NON_DIR;
      parentDirCache?.set(parent, cached);
    }
    if (cached === PARENT_DIR_MISSING) break;
    if (cached === PARENT_DIR_NON_DIR) return null;
  }
  return path.join(root, ...parts);
}

function invalidateParentDirCache(
  parentDirCache: Map<string, number | undefined>,
  root: string,
  logical: string,
): void {
  const parts = logical.split("/");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (parentDirCache.has(current)) parentDirCache.set(current, undefined);
  }
}

function documentDigest(target: string, stat: Stats): string | null {
  if (stat.isSymbolicLink()) return sha256Bytes(readlinkSync(target, { encoding: "buffer" }));
  return stat.isFile() ? sha256Bytes(readFileSync(target)) : null;
}

function isReadOnlyProjectionPath(logical: string): boolean {
  return isRouteOwnedReadOnlyProjection(resolveDocRoute(documentPath(logical)));
}

/** The shared fleet materialization owner; canonical absence removes only previously owned paths. */
export function applyCanonicalTree(input: {
  readonly layout: Pick<HarnessLayout, "authoredRoot" | "decisionsRoot">;
  readonly markerPath: string;
  readonly generation: number;
  readonly revision: number;
  readonly entries: ReadonlyMap<string, CanonicalTreeEntry>;
  readonly nodeTaskMaterializationPolicy?: {
    readonly requested: NodeTaskMaterializationPolicy;
    readonly previouslyApplied: NodeTaskMaterializationPolicy;
  };
  readonly changedPaths?: readonly string[];
  readonly selectedPaths?: readonly string[];
  readonly preview?: boolean;
  readonly acceptedRetired?: ReadonlyMap<string, string>;
  readonly readHistoricalDocument?: (logical: string) => { readonly blobSha256: string } | null;
  readonly readContent: (logical: string) => Uint8Array | null;
  readonly withFence?: WriteFence;
  readonly requirePreviousPaths?: (paths: readonly string[], previousEntries: Readonly<Record<string, string>>) => void;
}) {
  const markerPath = input.markerPath,
    markerExists = existsSync(markerPath),
    marker: {
      readonly revision?: number | null;
      readonly generation?: number;
      readonly entries?: Record<string, string>;
      readonly statTime?: number;
      readonly stats?: Record<string, MaterializedFileStat>;
      readonly symbolicLinkPointers?: readonly string[];
      /** Last node task policy whose mirror reconciliation completed without conflicts. */
      readonly nodeTaskMaterializationPolicy?: NodeTaskMaterializationPolicy;
    } = markerExists ? JSON.parse(readFileSync(markerPath, "utf8")) : {},
    previous = { revision: marker.revision ?? null, generation: marker.generation, entries: marker.entries ?? {} },
    hasMaterializationBaseline =
      markerExists &&
      previous.revision !== null &&
      marker.entries !== undefined &&
      (previous.generation === undefined || previous.generation === input.generation);
  input.requirePreviousPaths?.(Object.keys(previous.entries), previous.entries);
  const root = input.layout.authoredRoot,
    entries = { ...previous.entries },
    previousStats: Record<string, MaterializedFileStat> =
      hasMaterializationBaseline && marker.stats ? marker.stats : {},
    stats: Record<string, MaterializedFileStat> = { ...previousStats },
    previousSymbolicLinkPointers = new Set<string>(
      hasMaterializationBaseline && Array.isArray(marker.symbolicLinkPointers) ? marker.symbolicLinkPointers : [],
    ),
    symbolicLinkPointers: Record<string, true> = Object.fromEntries(
      [...previousSymbolicLinkPointers].map((logical) => [logical, true] as const),
    ),
    symbolicLinkPointerList = () => Object.keys(symbolicLinkPointers).sort(),
    nowMs = Date.now(),
    statSafeCutoffMs =
      hasMaterializationBaseline && typeof marker.statTime === "number"
        ? Math.min(marker.statTime, nowMs) - STAT_RACY_WINDOW_MS
        : null,
    dirtyPaths: string[] = [],
    settlements: MaterializationSettlement[] = [],
    degradedSymbolicLinks: DegradedSymbolicLinkDiagnostic[] = [];
  const selected = input.selectedPaths
    ? new Set(input.selectedPaths)
    : hasMaterializationBaseline && input.changedPaths
      ? new Set(input.changedPaths)
      : null;
  const coldDecisionPass = !input.selectedPaths && (!hasMaterializationBaseline || !input.changedPaths);
  const taskPolicyChanged =
    input.nodeTaskMaterializationPolicy !== undefined &&
    marker.nodeTaskMaterializationPolicy !== input.nodeTaskMaterializationPolicy.requested;
  if (
    selected !== null &&
    selected.size === 0 &&
    !coldDecisionPass &&
    (!input.acceptedRetired || input.acceptedRetired.size === 0)
  ) {
    if (
      !input.preview &&
      (!hasMaterializationBaseline ||
        previous.revision !== input.revision ||
        previous.generation !== input.generation ||
        taskPolicyChanged)
    ) {
      writeFileDurably(
        markerPath,
        JSON.stringify({
          revision: input.revision,
          generation: input.generation,
          entries,
          statTime: typeof marker.statTime === "number" ? marker.statTime : nowMs,
          stats,
          ...(input.nodeTaskMaterializationPolicy
            ? { nodeTaskMaterializationPolicy: input.nodeTaskMaterializationPolicy.requested }
            : marker.nodeTaskMaterializationPolicy === undefined
              ? {}
              : { nodeTaskMaterializationPolicy: marker.nodeTaskMaterializationPolicy }),
          ...(Object.keys(symbolicLinkPointers).length > 0 ? { symbolicLinkPointers: symbolicLinkPointerList() } : {}),
        }),
        undefined,
        input.withFence,
      );
    }
    return { fromRevision: previous.revision, toRevision: input.revision, dirtyPaths, settlements };
  }
  if (!input.preview)
    /* @gate-identity state-store/document.source.storage.src.canonical-tree-materialization.filesystem-store */ mkdirSync(
      root,
      { recursive: true },
    );
  const upsertTargets: Array<readonly [string, CanonicalTreeEntry]> = [];
  const removalTargets: Array<readonly [string, string]> = [];
  if (selected !== null) {
    for (const logical of selected) {
      const blob = input.entries.get(logical);
      if (blob !== undefined) upsertTargets.push([logical, blob]);
      else if (Object.hasOwn(previous.entries, logical)) removalTargets.push([logical, previous.entries[logical]!]);
    }
  } else {
    for (const entry of input.entries) upsertTargets.push(entry);
    for (const [logical, previousSha] of Object.entries(previous.entries)) {
      if (!input.entries.has(logical)) removalTargets.push([logical, previousSha]);
    }
  }
  const parentDirCache = new Map<string, number | undefined>();
  for (const [logical, blob] of upsertTargets) {
    const target = treeTarget(root, logical, parentDirCache);
    if (target === null) {
      dirtyPaths.push(logical);
      delete stats[logical];
      continue;
    }
    const targetStat = lstatSync(target, { throwIfNoEntry: false }),
      symbolicLink = projectedDocumentMode(blob.mediaType) === "120000";
    // Local files can change after materialization; compare them with the last successful write,
    // not the newer center blob. Explicit selections also preserve an unowned local file.
    if (targetStat) {
      const recorded = previousStats[logical];
      const materializedAsPointer = symbolicLink && previousSymbolicLinkPointers.has(logical);
      if (
        (!symbolicLink || materializedAsPointer) &&
        selected === null &&
        statSafeCutoffMs !== null &&
        recorded !== undefined &&
        blob.sha256 === previous.entries[logical] &&
        targetStat.isFile() &&
        recorded[1] < statSafeCutoffMs &&
        targetStat.size === recorded[0] &&
        targetStat.mtimeMs === recorded[1] &&
        targetStat.ctimeMs === recorded[2]
      ) {
        entries[logical] = blob.sha256;
        stats[logical] = recorded;
        continue;
      }
      const local = documentDigest(target, targetStat);
      const kindMatches =
        targetStat.isSymbolicLink() === symbolicLink || (materializedAsPointer && targetStat.isFile());
      if (local === blob.sha256 && kindMatches) {
        entries[logical] = blob.sha256;
        if (targetStat.isFile()) stats[logical] = [targetStat.size, targetStat.mtimeMs, targetStat.ctimeMs];
        else delete stats[logical];
        if (!symbolicLink || targetStat.isSymbolicLink()) delete symbolicLinkPointers[logical];
        continue;
      }
      if (
        local === null ||
        ((hasMaterializationBaseline || input.selectedPaths !== undefined) && local !== previous.entries[logical])
      ) {
        if (!targetStat.isFile() || symbolicLink || !isReadOnlyProjectionPath(logical)) {
          dirtyPaths.push(logical);
          delete stats[logical];
          continue;
        }
      }
    }
    const bytes = input.readContent(logical);
    if (bytes === null)
      throw Object.assign(new Error(`Replica document object is missing: ${logical}`), { code: "replica_corrupt" });
    settlements.push({ path: logical, action: targetStat ? "overwrite" : "restore", copy: null });
    if (!input.preview) {
      if (symbolicLink) {
        const linkTarget = Buffer.from(bytes).toString("utf8");
        const materialized = writeSymbolicLinkDurably(target, linkTarget, input.withFence);
        if (materialized === "pointer-file") {
          symbolicLinkPointers[logical] = true;
          degradedSymbolicLinks.push({ path: logical, target: linkTarget, code: "EPERM" });
        } else {
          delete symbolicLinkPointers[logical];
        }
      } else {
        writeFileDurably(target, bytes, undefined, input.withFence);
        delete symbolicLinkPointers[logical];
      }
      invalidateParentDirCache(parentDirCache, root, logical);
      const writtenStat = lstatSync(target, { throwIfNoEntry: false });
      if (writtenStat?.isFile()) stats[logical] = [writtenStat.size, writtenStat.mtimeMs, writtenStat.ctimeMs];
      else delete stats[logical];
    }
    entries[logical] = blob.sha256;
  }
  // A center deletion is represented by the path disappearing from the current cut. Remove only
  // files this mirror previously wrote; a local candidate remains untouched and is surfaced for
  // the caller to reconcile, just like a conflicting update.
  const removalParents = new Set<string>(),
    taskDirectories = new Set<string>(),
    collectTaskDirectories = (logical: string): void => {
      if (!logical.startsWith("tasks/task_")) return;
      for (
        let directory = path.posix.dirname(logical);
        directory.startsWith("tasks/task_");
        directory = path.posix.dirname(directory)
      )
        taskDirectories.add(directory);
    };
  for (const [logical, previousSha] of removalTargets) {
    const target = treeTarget(root, logical, parentDirCache),
      targetStat = target === null ? null : lstatSync(target, { throwIfNoEntry: false });
    if (targetStat === undefined) {
      collectTaskDirectories(logical);
      const existingParent = target === null ? null : lstatSync(path.dirname(target), { throwIfNoEntry: false });
      if (target !== null && existingParent?.isDirectory()) removalParents.add(path.dirname(target));
      delete entries[logical];
      delete stats[logical];
      delete symbolicLinkPointers[logical];
      continue;
    }
    if (
      target === null ||
      targetStat === null ||
      (documentDigest(target, targetStat) !== previousSha &&
        !(targetStat.isFile() && isReadOnlyProjectionPath(logical)))
    ) {
      dirtyPaths.push(logical);
      delete stats[logical];
      continue;
    }
    settlements.push({ path: logical, action: "delete", copy: null });
    if (!input.preview) {
      removeFileDurably(target, input.withFence, false);
      removalParents.add(path.dirname(target));
      invalidateParentDirCache(parentDirCache, root, logical);
    }
    collectTaskDirectories(logical);
    delete entries[logical];
    delete stats[logical];
    delete symbolicLinkPointers[logical];
  }
  if (!input.preview) for (const parent of removalParents) syncDirectory(parent);
  const historicalCandidates = new Map<string, string>();
  if (input.acceptedRetired)
    for (const [logical, expectedSha] of input.acceptedRetired) {
      if (selected && !selected.has(logical)) continue;
      if (input.entries.has(logical) || Object.hasOwn(previous.entries, logical)) continue;
      historicalCandidates.set(logical, expectedSha);
    }
  const decisionsRoot = lstatSync(input.layout.decisionsRoot, { throwIfNoEntry: false })?.isDirectory()
    ? input.layout.decisionsRoot
    : undefined;
  if (coldDecisionPass && decisionsRoot && input.readHistoricalDocument)
    for (const logical of decisionDirectoryFiles(decisionsRoot)) {
      if (input.entries.has(logical) || Object.hasOwn(previous.entries, logical) || historicalCandidates.has(logical))
        continue;
      const historical = input.readHistoricalDocument(logical);
      if (historical) historicalCandidates.set(logical, historical.blobSha256);
    }
  for (const [logical, expectedSha] of historicalCandidates) {
    const target = treeTarget(root, logical, parentDirCache);
    if (target === null || !lstatSync(target, { throwIfNoEntry: false })?.isFile()) continue;
    if (sha256Bytes(readFileSync(target)) !== expectedSha && !isReadOnlyProjectionPath(logical)) {
      dirtyPaths.push(logical);
      continue;
    }
    settlements.push({ path: logical, action: "delete", copy: null });
    if (!input.preview) {
      removeFileDurably(target, input.withFence);
      invalidateParentDirCache(parentDirCache, root, logical);
    }
  }
  if (!input.preview) {
    const nodeTaskMaterializationPolicy =
      input.nodeTaskMaterializationPolicy === undefined
        ? marker.nodeTaskMaterializationPolicy
        : dirtyPaths.length === 0
          ? input.nodeTaskMaterializationPolicy.requested
          : (marker.nodeTaskMaterializationPolicy ?? input.nodeTaskMaterializationPolicy.previouslyApplied);
    const deletedPaths = settlements.filter(({ action }) => action === "delete").map(({ path }) => path);
    if (deletedPaths.length > 0 || coldDecisionPass || taskDirectories.size > 0) {
      localGitWorktreeSettlement.retireEmptyDirectories(
        root,
        [
          ...decisionDirectoryRetirements(deletedPaths, decisionsRoot, { cold: coldDecisionPass }),
          ...taskDirectories,
        ].sort((a, b) => b.split("/").length - a.split("/").length),
        input.withFence,
      );
    }
    writeFileDurably(
      markerPath,
      JSON.stringify({
        revision: input.revision,
        generation: input.generation,
        entries,
        statTime: nowMs,
        stats,
        ...(nodeTaskMaterializationPolicy === undefined ? {} : { nodeTaskMaterializationPolicy }),
        ...(Object.keys(symbolicLinkPointers).length > 0 ? { symbolicLinkPointers: symbolicLinkPointerList() } : {}),
      }),
      undefined,
      input.withFence,
    );
  }
  return {
    fromRevision: previous.revision,
    toRevision: input.revision,
    dirtyPaths,
    settlements,
    ...(degradedSymbolicLinks.length > 0 ? { degradedSymbolicLinks } : {}),
  };
}

/** Revocation withdraws every mirror-owned path, including locally edited copies. */
export function revokeCanonicalTree(authoredRoot: string, markerPath: string): void {
  if (!existsSync(markerPath)) return;
  const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { readonly entries?: Record<string, string> },
    parentDirCache = new Map<string, number | undefined>();
  for (const logical of Object.keys(marker.entries ?? {})) {
    const file = treeTarget(authoredRoot, logical, parentDirCache);
    if (file === null) continue;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() || stat?.isSymbolicLink()) {
      removeFileDurably(file);
      invalidateParentDirCache(parentDirCache, authoredRoot, logical);
    }
  }
  removeFileDurably(markerPath);
}
