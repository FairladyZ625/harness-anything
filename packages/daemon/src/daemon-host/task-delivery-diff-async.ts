import { addAbortListener } from "node:events";
import { parseGitDiffPatch } from "@harness-anything/application/internal/queries/task-delivery-diff-read.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { DaemonGuiReadResultMap } from "./protocol/daemon-protocol-results.ts";
import { runProcessTextAsync } from "./process-port.ts";

export const MAX_GIT_PROCESSES = 4;
export const MAX_QUEUED_GIT_READS = 64;
const diffArgs = (baseline: string, commit: string) => [
  "diff",
  "--no-ext-diff",
  "--no-color",
  "--unified=3",
  baseline,
  commit,
  "--",
];
const waitingForGit: Array<() => void> = [];
let activeGitProcesses = 0;

export class GitReadOverloaded extends Error {
  readonly code = "read_overloaded";
}

export async function withBoundedGitSlot<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  overloadMessage = "Git read queue is full.",
): Promise<T> {
  signal?.throwIfAborted();
  if (activeGitProcesses === MAX_GIT_PROCESSES) {
    if (waitingForGit.length >= MAX_QUEUED_GIT_READS) throw new GitReadOverloaded(overloadMessage);
    await new Promise<void>((resolve, reject) => {
      const reserve = () => {
        abortListener?.[Symbol.dispose]();
        resolve();
      };
      const abortListener =
        signal &&
        addAbortListener(signal, () => {
          const index = waitingForGit.indexOf(reserve);
          if (index >= 0) {
            waitingForGit.splice(index, 1);
            reject(signal.reason);
          }
        });
      waitingForGit.push(reserve);
    });
  } else {
    activeGitProcesses++;
  }
  try {
    signal?.throwIfAborted();
    return await operation();
  } finally {
    const next = waitingForGit.shift();
    if (next) next();
    else activeGitProcesses--;
  }
}

export type AsyncGitDiffRunner = (rootDir: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;

const defaultGitDiffRunner: AsyncGitDiffRunner = (rootDir, args, signal) =>
  runProcessTextAsync("git", args, rootDir, undefined, undefined, signal, {
    timeoutMs: storageReadPolicy.defaultValue.deadlines.query,
    maxBuffer: 2 * 1024 * 1024,
  });

export async function completeTaskDeliveryDiff(
  rootDir: string,
  basis: DaemonGuiReadResultMap["repo.tasks.deliveryDiff.read"],
  signal?: AbortSignal,
  runDiff: AsyncGitDiffRunner = defaultGitDiffRunner,
): Promise<DaemonGuiReadResultMap["repo.tasks.deliveryDiff.read"]> {
  if (basis.baseline === null || basis.commitSha === null) return basis;
  return await withBoundedGitSlot(
    async () => {
      const patch = await runDiff(rootDir, diffArgs(basis.baseline!, basis.commitSha!), signal);
      return { ...basis, ...parseGitDiffPatch(patch) };
    },
    signal,
    "Delivery diff queue is full.",
  );
}
