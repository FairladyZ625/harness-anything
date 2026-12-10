import { addAbortListener } from "node:events";
import { parseGitDiffPatch } from "@harness-anything/application/internal/queries/task-delivery-diff-read.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { DaemonGuiReadResultMap } from "./protocol/daemon-protocol-results.ts";
import { runProcessTextAsync } from "./process-port.ts";

const maxGitProcesses = 4;
const maxQueuedGitReads = 64;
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

class GitReadOverloaded extends Error {
  readonly code = "read_overloaded";
}

export async function completeTaskDeliveryDiff(
  rootDir: string,
  basis: DaemonGuiReadResultMap["repo.tasks.deliveryDiff.read"],
  signal?: AbortSignal,
): Promise<DaemonGuiReadResultMap["repo.tasks.deliveryDiff.read"]> {
  if (basis.baseline === null || basis.commitSha === null) return basis;
  signal?.throwIfAborted();
  if (activeGitProcesses === maxGitProcesses) {
    if (waitingForGit.length >= maxQueuedGitReads) throw new GitReadOverloaded("Delivery diff queue is full.");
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
    const patch = await runProcessTextAsync(
      "git",
      diffArgs(basis.baseline, basis.commitSha),
      rootDir,
      undefined,
      undefined,
      signal,
      { timeoutMs: storageReadPolicy.defaultValue.deadlines.query, maxBuffer: 1024 * 1024 },
    );
    return { ...basis, ...parseGitDiffPatch(patch) };
  } finally {
    const next = waitingForGit.shift();
    if (next) next();
    else activeGitProcesses--;
  }
}
