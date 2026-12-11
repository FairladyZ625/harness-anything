import { statfs as readStatfs, statfsSync as readStatfsSync } from "node:fs";
import { consumeKnownError } from "@harness-anything/kernel";

export class RuntimeAdmissionRefused extends Error {
  readonly kind: "disk" | "concurrency";

  constructor(kind: "disk" | "concurrency") {
    super(kind === "disk" ? "disk admission refused" : "process admission refused");
    this.name = "RuntimeAdmissionRefused";
    this.kind = kind;
  }
}

const PROCESS_SLOT_CAP = 128;
const DEFAULT_MIN_FREE_BYTES = 32 * 1024 * 1024;

interface AdmissionConfig {
  readonly maxConcurrent: number;
  readonly minFreeBytes: number;
}

let config: AdmissionConfig = {
  maxConcurrent: PROCESS_SLOT_CAP,
  minFreeBytes: DEFAULT_MIN_FREE_BYTES,
};
let inflight = 0;

export function configureRuntimeProcessAdmission(next: {
  readonly maxConcurrent?: number;
  readonly minFreeBytes?: number;
}): void {
  config = {
    maxConcurrent: next.maxConcurrent ?? config.maxConcurrent,
    minFreeBytes: next.minFreeBytes ?? config.minFreeBytes,
  };
}

export function resetRuntimeProcessAdmission(): void {
  config = { maxConcurrent: PROCESS_SLOT_CAP, minFreeBytes: DEFAULT_MIN_FREE_BYTES };
  inflight = 0;
}

export function runtimeProcessAdmissionInflight(): number {
  return inflight;
}

function availableBytes(rootDir: string): Promise<number | null> {
  return new Promise((resolve) => {
    readStatfs(rootDir, (error, stats) => {
      if (error) {
        resolve(null);
        return;
      }
      const available = Number(stats.bavail) * Number(stats.bsize);
      resolve(Number.isFinite(available) ? available : null);
    });
  });
}

function availableBytesSync(rootDir: string): number | null {
  try {
    const stats = readStatfsSync(rootDir);
    const available = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(available) ? available : null;
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}

function reservePermit(free: number | null): { readonly release: () => void } {
  if (free !== null && free < config.minFreeBytes) throw new RuntimeAdmissionRefused("disk");
  if (inflight >= config.maxConcurrent) throw new RuntimeAdmissionRefused("concurrency");
  inflight += 1;
  let spent = false;
  return {
    release(): void {
      if (spent) return;
      spent = true;
      inflight = Math.max(0, inflight - 1);
    },
  };
}

/** Admit one child process synchronously so launch cannot interleave with cell teardown. */
export function acquireRuntimeProcessPermitSync(rootDir: string): { readonly release: () => void } {
  return reservePermit(availableBytesSync(rootDir));
}

/** Admit one child process. A full disk or a full concurrency budget refuses before spawn. */
export async function acquireRuntimeProcessPermit(rootDir: string): Promise<{ readonly release: () => void }> {
  return reservePermit(await availableBytes(rootDir));
}
