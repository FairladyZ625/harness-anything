import net from "node:net";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

// CLI commands load this module to observe the daemon PID before each request. Keep the
// lint marker local, as in the line client, so observation does not load the kernel runtime.
function consumeKnownError(error: unknown): void {
  void error;
}

// The daemon singleton is one process per (userRoot, daemonId). The claim is a
// pidfile created with O_EXCL (atomic test-and-set): the second serve reads the
// holder pid, verifies liveness with kill(pid, 0), and defers to it. A holder
// that is provably dead is replaced, so a crashed daemon never wedges the slot.
export interface DaemonSingletonHeld {
  readonly claim: "acquired";
  readonly release: () => void;
}
export interface DaemonSingletonIncumbent {
  readonly claim: "incumbent";
  readonly pid: number | null;
  readonly witness: "unix-socket" | "singleton-lock";
}
export type DaemonSingletonOutcome = DaemonSingletonHeld | DaemonSingletonIncumbent;
export function daemonPidPath(userRoot: string, daemonId: string): string {
  return path.join(userRoot, `daemon-${safeRuntimeId(daemonId)}.pid`);
}
export function daemonSingletonLockPath(userRoot: string, daemonId: string): string {
  return path.join(userRoot, `daemon-${safeRuntimeId(daemonId)}.singleton.lock`);
}
export function daemonAutostartLockPath(userRoot: string, daemonId: string): string {
  return path.join(userRoot, `daemon-${safeRuntimeId(daemonId)}.autostart.lock`);
}
export function readDaemonPid(userRoot: string, daemonId: string): number | null {
  return readPidFile(daemonPidPath(userRoot, daemonId));
}
export function readLockPid(lockPath: string): number | null {
  return readPidFile(lockPath);
}
// External stop control reads the lock holder to refuse signalling through stale bookkeeping:
// a slot whose lock names a different pid belongs to that pid, not to the one in the pid file.
export function readDaemonSingletonLockPid(userRoot: string, daemonId: string): number | null {
  return readPidFile(daemonSingletonLockPath(userRoot, daemonId));
}
/**
 * Generic cross-process O_EXCL PID lock file (F7: serializes cross-process break-glass promotion
 * across eligibility verification, daemon shutdown, singleton claim, and promotion audit write).
 */
export async function acquireDaemonProcessLock(
  lockPath: string,
  pid: number = process.pid,
): Promise<
  { readonly owner: true; readonly release: () => void } | { readonly owner: false; readonly pid: number | null }
> {
  const result = await acquireDaemonAutostartFlight({
    userRoot: path.dirname(lockPath),
    daemonId: "",
    lockPath,
    pid,
  });
  return result.owner ? { owner: true, release: result.release } : { owner: false, pid: readPidFile(lockPath) };
}

export async function acquireDaemonAutostartFlight(input: {
  readonly userRoot: string;
  readonly daemonId: string;
  readonly lockPath?: string;
  readonly pid?: number;
}): Promise<{ readonly owner: boolean; readonly release: () => void }> {
  const { processLockHolderDead } = await import("./process-port.ts");
  const pid = input.pid ?? process.pid,
    lockPath = input.lockPath ?? daemonAutostartLockPath(input.userRoot, input.daemonId);
  /* @gate-identity state-store/runtime-instance.daemon-singleton */ mkdirSync(path.dirname(lockPath), {
    recursive: true,
  });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      /* @gate-identity state-store/runtime-instance.daemon-singleton */ writeFileSync(lockPath, `${pid}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      return { owner: true, release: () => releaseIfHeld(lockPath, pid) };
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
      consumeKnownError(error);
      await readHolderPid(lockPath);
      // The grace wait yields: a competing recovery may already have installed its claim.
      const owner = readPidFile(lockPath);
      if (owner !== null && !processLockHolderDead(lockPath, owner)) return { owner: false, release: () => undefined };
      try {
        /* @gate-identity state-store/runtime-instance.daemon-singleton */ unlinkSync(lockPath);
      } catch (cleanup) {
        if (!isCode(cleanup, "ENOENT")) throw cleanup;
        consumeKnownError(cleanup);
      }
    }
  }
  throw singletonError(
    `The daemon autostart lock at ${lockPath} could not be claimed after repeated stale-holder replacement.`,
  );
}
export async function acquireDaemonSingleton(input: {
  readonly userRoot: string;
  readonly daemonId: string;
  readonly endpoint: string;
  readonly pid?: number;
  readonly probe?: (socketPath: string) => Promise<boolean>;
}): Promise<DaemonSingletonOutcome> {
  const { processLockHolderDead } = await import("./process-port.ts");
  const pid = input.pid ?? process.pid,
    probe = input.probe ?? daemonSocketProbe,
    lockPath = daemonSingletonLockPath(input.userRoot, input.daemonId);
  /* @gate-identity state-store/runtime-instance.daemon-singleton */ mkdirSync(input.userRoot, { recursive: true });
  // A socket that accepts connections is a live incumbent even when the lock
  // bookkeeping is absent (a daemon started by an older build holds no lock).
  if (await probe(input.endpoint))
    return { claim: "incumbent", pid: readDaemonPid(input.userRoot, input.daemonId), witness: "unix-socket" };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      /* @gate-identity state-store/runtime-instance.daemon-singleton */ writeFileSync(lockPath, `${pid}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
      consumeKnownError(error);
      await readHolderPid(lockPath);
      const holder = readPidFile(lockPath);
      if (holder !== null && !processLockHolderDead(lockPath, holder))
        return { claim: "incumbent", pid: holder, witness: "singleton-lock" };
      try {
        /* @gate-identity state-store/runtime-instance.daemon-singleton */ unlinkSync(lockPath);
      } catch (cleanup) {
        if (!isCode(cleanup, "ENOENT")) throw cleanup;
        consumeKnownError(cleanup);
      }
      continue;
    }
    // The slot was free when probed, but an older-build daemon may have bound
    // the socket while we were claiming the lock; it still outranks this claim.
    if (await probe(input.endpoint)) {
      releaseIfHeld(lockPath, pid);
      return { claim: "incumbent", pid: readDaemonPid(input.userRoot, input.daemonId), witness: "unix-socket" };
    }
    return { claim: "acquired", release: () => releaseIfHeld(lockPath, pid) };
  }
  throw singletonError(
    `The daemon singleton lock at ${lockPath} could not be claimed after repeated stale-holder replacement.`,
  );
}
// An empty or unparsable lock body is usually a creator between its atomic
// create and its pid write; give that window a short grace before replacing.
async function readHolderPid(lockPath: string): Promise<number | null> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const pid = readPidFile(lockPath);
    if (pid !== null) return pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return readPidFile(lockPath);
}
function readPidFile(target: string): number | null {
  try {
    const pid = Number(readFileSync(target, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}
function releaseIfHeld(lockPath: string, pid: number): void {
  if (readPidFile(lockPath) === pid)
    try {
      /* @gate-identity state-store/runtime-instance.daemon-singleton */ unlinkSync(lockPath);
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error;
      consumeKnownError(error);
    }
}
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (!isCode(error, "EPERM")) consumeKnownError(error);
    return isCode(error, "EPERM");
  }
}
export function daemonProcessAlive(pid: number): boolean {
  return processAlive(pid);
}
/** A daemon removes its own pid file on the way out, but only when it gets to run shutdown.
 * Windows has no signals: process.kill terminates unconditionally and no handler runs, so the
 * file outlives the process and whoever killed it has to clear the bookkeeping (#1565). */
export function releaseDaemonPidFile(userRoot: string, daemonId: string, pid: number): void {
  releaseIfHeld(daemonPidPath(userRoot, daemonId), pid);
}
/**
 * External stop control clears a singleton lock left by a process that could
 * not run its shutdown handler (Windows process termination). Compare the
 * recorded PID before unlinking so a replacement daemon cannot lose its lock.
 */
export function releaseDaemonSingletonLock(userRoot: string, daemonId: string, pid: number): void {
  releaseIfHeld(daemonSingletonLockPath(userRoot, daemonId), pid);
}
export async function daemonSocketProbe(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath),
      finish = (up: boolean) => {
        socket.destroy();
        resolve(up);
      };
    const timer = setTimeout(() => finish(false), 250);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}
function isCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}
function singletonError(text: string): Error {
  const error = new Error(text) as Error & { code: string };
  error.code = "daemon_singleton_lock_failed";
  return error;
}
function safeRuntimeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/gu, "-");
}
