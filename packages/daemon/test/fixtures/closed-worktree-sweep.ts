import {
  closedTaskWorktreePass,
  type ReconciledTaskWorktree,
  type TaskWorktreeLifecycleInput,
} from "../../src/daemon-host/task-worktree.ts";

type Reclaim = () => Promise<readonly ReconciledTaskWorktree[]>;

/** One whole sweep as the repository runs it: the pass, then each removal through `write`, one at a time. */
export async function sweepClosedWorktrees(
  input: TaskWorktreeLifecycleInput,
  { kept = new Set<string>(), write = (work: Reclaim) => work() } = {},
): Promise<readonly ReconciledTaskWorktree[]> {
  const pass = await closedTaskWorktreePass(input, kept),
    rows = [...pass.rows];
  for (const reclaim of pass.reclaims) rows.push(...(await write(reclaim)));
  return rows;
}
