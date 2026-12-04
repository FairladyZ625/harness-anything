import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export class LocalCheckLockBusyError extends Error {}

export function parseConcurrency(value) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1 || count > 256) {
    throw new Error(`local check concurrency must be an integer from 1 to 256, received ${value}`);
  }
  return count;
}

export async function acquireLocalCheckLocks({
  repoRoot,
  maxConcurrency,
  wait,
  pollMs = 2000,
  lockRoot = path.join(tmpdir(), "harness-local-check"),
  pid = process.pid,
  isAlive = processAlive,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  mkdirSync(path.join(lockRoot, "worktrees"), { recursive: true });
  mkdirSync(path.join(lockRoot, "slots"), { recursive: true });
  const worktreeId = createHash("sha256").update(realpathSync(repoRoot)).digest("hex");
  const token = `${pid}-${randomUUID()}`;
  const worktreeLock = path.join(lockRoot, "worktrees", `${worktreeId}.lock`);
  const slotLocks = Array.from({ length: maxConcurrency }, (_, index) =>
    path.join(lockRoot, "slots", `${index}.lock`),
  );
  let announcedWait = false;

  for (;;) {
    const worktreeOwner = acquireOne(worktreeLock, token, { pid, isAlive });
    if (worktreeOwner === null) {
      if (!wait) throw new LocalCheckLockBusyError("a local check already runs in this worktree; --no-wait set, exiting.");
      if (!announcedWait) {
        console.log("Another local check is running in this worktree. Waiting for its lock...");
        announcedWait = true;
      }
      await pause(pollMs);
      continue;
    }

    try {
      for (const slotLock of slotLocks) {
        const slotOwner = acquireOne(slotLock, token, { pid, isAlive });
        if (slotOwner !== null) {
          return () => {
            release(slotOwner, token);
            release(worktreeOwner, token);
          };
        }
      }
    } catch (error) {
      release(worktreeOwner, token);
      throw error;
    }

    release(worktreeOwner, token);
    if (!wait) {
      throw new LocalCheckLockBusyError(
        `all ${maxConcurrency} local check slots are in use; --no-wait set, exiting.`,
      );
    }
    if (!announcedWait) {
      console.log(`All ${maxConcurrency} local check slots are in use. Waiting for a host slot...`);
      announcedWait = true;
    }
    await pause(pollMs);
  }
}

function acquireOne(lockPath, token, { pid, isAlive }) {
  try {
    mkdirSync(lockPath);
    try {
      writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid, token }), { flag: "wx" });
    } catch (error) {
      rmSync(lockPath, { recursive: true, force: true });
      throw error;
    }
    return lockPath;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }

  const owner = readOwner(lockPath);
  if (owner !== null && !isAlive(owner.pid)) {
    const stalePath = `${lockPath}.stale-${token}`;
    try {
      // The rename chooses one reclaimer. Inspect the moved owner before deleting so a
      // concurrently replaced live lock cannot be removed based on an older read.
      renameSync(lockPath, stalePath);
      const movedOwner = readOwner(stalePath);
      if (movedOwner?.token === owner.token && !isAlive(movedOwner.pid)) {
        rmSync(stalePath, { recursive: true, force: true });
        return acquireOne(lockPath, token, { pid, isAlive });
      } else {
        try {
          renameSync(stalePath, lockPath);
        } catch (restoreError) {
          if (restoreError.code !== "EEXIST") throw restoreError;
          rmSync(stalePath, { recursive: true, force: true });
        }
      }
      return null;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
    }
  } else if (owner === null && staleLock(lockPath)) {
    const stalePath = `${lockPath}.stale-${token}`;
    try {
      renameSync(lockPath, stalePath);
      if (readOwner(stalePath) === null && staleLock(stalePath)) {
        rmSync(stalePath, { recursive: true, force: true });
        return acquireOne(lockPath, token, { pid, isAlive });
      } else {
        try {
          renameSync(stalePath, lockPath);
        } catch (restoreError) {
          if (restoreError.code !== "EEXIST") throw restoreError;
          rmSync(stalePath, { recursive: true, force: true });
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
    }
  }
  return null;
}

function staleLock(lockPath) {
  try {
    return Date.now() - statSync(lockPath).mtimeMs > 30_000;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function readOwner(lockPath) {
  try {
    const owner = JSON.parse(readFileSync(path.join(lockPath, "owner.json"), "utf8"));
    return Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.token === "string" ? owner : null;
  } catch {
    return null;
  }
}

function release(lockPath, token) {
  if (readOwner(lockPath)?.token === token) rmSync(lockPath, { recursive: true, force: true });
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
