import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OidcSessionStorePort } from "@harness-anything/kernel";
import { unavailable } from "./oidc-session-helpers.ts";

const DEFAULT_STALE_LOCK_MS = 30_000;
const CORRUPT_LOCK_GRACE_MS = 2_000;
const DEFAULT_MAX_WAIT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 25;

interface SessionLockRecord {
  readonly pid?: unknown;
  readonly token?: unknown;
  readonly acquiredAt?: unknown;
}

const inProcessStoreQueues = new WeakMap<OidcSessionStorePort, Promise<unknown>>();

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as { readonly code?: unknown }).code
    : undefined;
}

function probeProcessPid(pid: number): "alive" | "dead" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return errorCode(error) === "ESRCH" ? "dead" : "alive";
  }
}

function readLockSnapshot(lockFile: string): { readonly raw: string; readonly mtimeMs: number } | "absent" | "busy" {
  try {
    return { raw: readFileSync(lockFile, "utf8"), mtimeMs: statSync(lockFile).mtimeMs };
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "absent" : "busy";
  }
}

function parseLockRecord(raw: string): { readonly record: SessionLockRecord | null } {
  try {
    const candidate = JSON.parse(raw) as unknown;
    return {
      record:
        candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
          ? (candidate as SessionLockRecord)
          : null,
    };
  } catch {
    return { record: null };
  }
}

function unlinkIfUnchanged(lockFile: string, expectedRaw: string): "reclaimed" | "busy" {
  try {
    if (readFileSync(lockFile, "utf8") !== expectedRaw) return "busy";
    /* @gate-identity state-store/runtime-instance.authorization-session */ unlinkSync(lockFile);
    return "reclaimed";
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "reclaimed" : "busy";
  }
}

function tryReclaimStaleLock(lockFile: string, staleLockMs: number, nowMs: number): boolean {
  const snapshot = readLockSnapshot(lockFile);
  if (typeof snapshot === "string") return snapshot === "absent";
  const parsed = parseLockRecord(snapshot.raw).record;
  const staleByAge =
    typeof parsed?.acquiredAt === "number" && Number.isFinite(parsed.acquiredAt)
      ? nowMs - parsed.acquiredAt >= staleLockMs
      : nowMs - snapshot.mtimeMs >= CORRUPT_LOCK_GRACE_MS;
  const staleByPid =
    typeof parsed?.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
      ? probeProcessPid(parsed.pid) === "dead"
      : false;
  if (!staleByAge && !staleByPid) return false;
  return unlinkIfUnchanged(lockFile, snapshot.raw) === "reclaimed";
}

function tryCreateLockFile(lockFile: string, token: string): "acquired" | "exists" {
  try {
    const fd = /* @gate-identity state-store/runtime-instance.authorization-session */ openSync(lockFile, "wx", 0o600);
    try {
      const record = `${JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() })}\n`;
      /* @gate-identity state-store/runtime-instance.authorization-session */ writeFileSync(fd, record, "utf8");
    } finally {
      /* @gate-identity state-store/runtime-instance.authorization-session */ closeSync(fd);
    }
    return "acquired";
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return "exists";
  }
}

function releaseOwnedLock(lockFile: string, token: string): "released" | "ignored" {
  try {
    const raw = readFileSync(lockFile, "utf8"),
      parsed = JSON.parse(raw) as SessionLockRecord;
    if (parsed.token !== token) return "ignored";
    /* @gate-identity state-store/runtime-instance.authorization-session */ unlinkSync(lockFile);
    return "released";
  } catch {
    return "ignored";
  }
}

/**
 * Windows/NTFS-safe cross-process lock using atomic exclusive file creation (`openSync(..., "wx")`),
 * bounded wait, and stale-lock recovery (dead PID or expired age).
 */
export async function withSessionFileLock<T>(
  lockFile: string,
  operation: () => Promise<T>,
  options: {
    readonly staleLockMs?: number;
    readonly maxWaitMs?: number;
    readonly pollIntervalMs?: number;
  } = {},
): Promise<T> {
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
    maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
    pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    token = randomBytes(16).toString("hex"),
    deadline = Date.now() + maxWaitMs;
  /* @gate-identity state-store/runtime-instance.authorization-session */ mkdirSync(path.dirname(lockFile), {
    recursive: true,
    mode: 0o700,
  });
  while (tryCreateLockFile(lockFile, token) !== "acquired") {
    const nowMs = Date.now();
    if (tryReclaimStaleLock(lockFile, staleLockMs, nowMs)) continue;
    if (nowMs >= deadline)
      throw unavailable("Timed out waiting for another local process to finish updating the OIDC session.");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, deadline - nowMs)));
      timer.unref?.();
    });
  }
  try {
    return await operation();
  } finally {
    releaseOwnedLock(lockFile, token);
  }
}

/** Uses the store's cross-process lock when available, falling back to per-store in-process serialization. */
export function withSessionStoreLock<T>(sessionStore: OidcSessionStorePort, operation: () => Promise<T>): Promise<T> {
  if (sessionStore.withLock) return sessionStore.withLock(operation);
  const previous = inProcessStoreQueues.get(sessionStore) ?? Promise.resolve(),
    run = previous.then(operation);
  inProcessStoreQueues.set(
    sessionStore,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}
