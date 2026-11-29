import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { writeFileDurably } from "../../../storage/src/durable-file.ts";
import { resolveOwnedLocalDirectory } from "./local-root-paths.ts";

const stateSchema = "dispatch-adoption-state/v1" as const;
const dispatchFilePattern = /^(dispatch_[a-f0-9]{24})\.jsonl$/u;

export interface UnrecoverableDispatchRecord {
  readonly code: string;
  readonly message: string;
  readonly runtimeSessionId: string;
  readonly recordedAt: string;
}

export interface DispatchAdoptionState {
  readonly schema: typeof stateSchema;
  readonly settledByOwner: Readonly<Record<string, readonly string[]>>;
  readonly unrecoverable: Readonly<Record<string, UnrecoverableDispatchRecord>>;
}

function emptyAdoptionState(): DispatchAdoptionState {
  return {
    schema: stateSchema,
    settledByOwner: {},
    unrecoverable: {},
  };
}

function adoptionStateDirectory(rootDir: string, allowMissing = false): string | null {
  return resolveOwnedLocalDirectory(resolveHarnessLayout(rootDir), ["runtime", "dispatches"], allowMissing);
}

export function dispatchAdoptionStatePath(rootDir: string): string {
  return path.join(resolveHarnessLayout(rootDir).localRoot, "runtime", "dispatches", "adoption-settled.json");
}

function liveDispatchIdsInDirectory(directory: string | null): Set<string> | null {
  if (directory === null) return null;
  const ids = new Set<string>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = dispatchFilePattern.exec(entry.name);
    if (match?.[1]) ids.add(match[1]);
  }
  return ids;
}

function validUnrecoverableRecord(value: unknown): value is UnrecoverableDispatchRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.code === "string" &&
    record.code.length > 0 &&
    typeof record.message === "string" &&
    typeof record.runtimeSessionId === "string" &&
    record.runtimeSessionId.length > 0 &&
    typeof record.recordedAt === "string"
  );
}

export function readDispatchAdoptionState(rootDir: string): DispatchAdoptionState {
  const directory = adoptionStateDirectory(rootDir);
  if (directory === null) return emptyAdoptionState();
  const file = path.join(directory, "adoption-settled.json");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return emptyAdoptionState();
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const missing =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT";
    if (missing) return { schema: stateSchema, settledByOwner: {}, unrecoverable: {} };
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return emptyAdoptionState();
  const record = parsed as Record<string, unknown>;
  if (record.schema !== stateSchema) return emptyAdoptionState();
  const settledByOwner: Record<string, readonly string[]> = {};
  if (record.settledByOwner && typeof record.settledByOwner === "object" && !Array.isArray(record.settledByOwner)) {
    for (const [owner, ids] of Object.entries(record.settledByOwner as Record<string, unknown>)) {
      if (!Array.isArray(ids)) continue;
      const clean = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
      if (clean.length > 0) settledByOwner[owner] = clean;
    }
  }
  const unrecoverable: Record<string, UnrecoverableDispatchRecord> = {};
  if (record.unrecoverable && typeof record.unrecoverable === "object" && !Array.isArray(record.unrecoverable)) {
    for (const [dispatchId, entry] of Object.entries(record.unrecoverable as Record<string, unknown>)) {
      if (dispatchId.length > 0 && validUnrecoverableRecord(entry)) unrecoverable[dispatchId] = entry;
    }
  }
  return { schema: stateSchema, settledByOwner, unrecoverable };
}

export function writeDispatchAdoptionState(
  rootDir: string,
  input: {
    readonly owner: string;
    readonly settledDispatchIds: ReadonlySet<string>;
    readonly unrecoverable: ReadonlyMap<string, UnrecoverableDispatchRecord>;
    readonly activeDispatchIds?: ReadonlySet<string>;
  },
): void {
  const directory = adoptionStateDirectory(rootDir, true);
  if (directory === null) return;
  const liveIds = liveDispatchIdsInDirectory(adoptionStateDirectory(rootDir));
  const previous = readDispatchAdoptionState(rootDir);

  const settledByOwner: Record<string, readonly string[]> = {};
  for (const [owner, ids] of Object.entries(previous.settledByOwner)) {
    const retained = liveIds ? ids.filter((id) => liveIds.has(id)) : [...ids];
    if (retained.length > 0) settledByOwner[owner] = retained;
  }
  const ownerSettled = [...input.settledDispatchIds].filter((id) => !liveIds || liveIds.has(id)).sort();
  if (ownerSettled.length > 0) settledByOwner[input.owner] = ownerSettled;
  else delete settledByOwner[input.owner];

  const unrecoverable: Record<string, UnrecoverableDispatchRecord> = {};
  for (const [dispatchId, record] of input.unrecoverable) {
    if (!liveIds || liveIds.has(dispatchId) || input.activeDispatchIds?.has(dispatchId)) {
      unrecoverable[dispatchId] = record;
    }
  }

  const next: DispatchAdoptionState = {
    schema: stateSchema,
    settledByOwner,
    unrecoverable,
  };
  writeFileDurably(dispatchAdoptionStatePath(rootDir), `${JSON.stringify(next)}\n`, 0o600);
}
