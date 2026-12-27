import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  INITIAL_SETTINGS_V1,
  effectiveCloseoutGates,
  reduceTaskEvent,
  type TaskLifecycleSnapshot,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

export function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

const submitted: TaskLifecycleSnapshot = lifecycleFixture().events.slice(0, 3).reduce(reduceTaskEvent, {
  revision: 0,
  task: null,
  executions: [],
  reviews: [],
  consents: [],
  gateWitnesses: [],
  edgesTaken: [],
  lease: null,
});

/** One submitted cut that delivered `commitSha` from `baseline`, annotated as merged by `mergeSha`. */
export function delivered(commitSha: string, baseline: string, mergeSha?: string): TaskLifecycleSnapshot {
  return {
    ...submitted,
    executions: submitted.executions.map((execution) => ({
      ...execution,
      submission: execution.submission
        ? {
            ...execution.submission,
            commitSha,
            completionContract: {
              ...execution.submission.completionContract,
              closeoutGates: effectiveCloseoutGates({ profile: "standard" }, { review: false, consent: false }),
            },
          }
        : null,
      deliveryBaseline: { kind: "commit" as const, commitSha: baseline },
      annotations: [
        ...(execution.annotations ?? []),
        ...(mergeSha
          ? [
              {
                kind: "correction" as const,
                note: `merge_commit_sha:${mergeSha}`,
                actor: execution.actor,
                annotatedAt: "2026-12-03T00:00:00.000Z",
              },
            ]
          : []),
      ],
    })),
  };
}

/**
 * A repository holding every delivery shape the merge judgment distinguishes, plus `merged`
 * ordinary --no-ff merges whose delivered head is the merge's second parent.
 */
export function deliveryRepository(t: { after: (fn: () => void) => void }, merged: number) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-git-fact-batch-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  const commit = (file: string, text: string) => {
    writeFileSync(path.join(root, file), text);
    git(root, "add", "-A");
    git(root, "commit", "-qm", text);
    return git(root, "rev-parse", "HEAD");
  };
  const baseline = commit("base.txt", "base\n"),
    snapshots: TaskLifecycleSnapshot[] = [];
  for (let index = 0; index < merged; index += 1) {
    git(root, "switch", "-qc", `delivery-${index}`, "main");
    const head = commit(`delivery-${index}.txt`, `delivery ${index}\n`);
    git(root, "switch", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "-m", `merge ${index}`, `delivery-${index}`);
    snapshots.push(delivered(head, baseline, git(root, "rev-parse", "HEAD")));
  }
  // The submitted commit is an older commit of the merged branch: ancestry, not parenthood.
  git(root, "switch", "-qc", "longer", "main");
  const submittedEarly = commit("longer.txt", "submitted\n");
  commit("longer.txt", "follow-up after submit\n");
  git(root, "switch", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "-m", "merge longer", "longer");
  snapshots.push(delivered(submittedEarly, baseline, git(root, "rev-parse", "HEAD")));
  // A squash merge contains the delivered paths without containing the commit.
  git(root, "switch", "-qc", "squashed", "main");
  const squashedHead = commit("squashed.txt", "squashed\n");
  git(root, "switch", "-q", "main");
  git(root, "merge", "-q", "--squash", "squashed");
  git(root, "commit", "-qm", "squash");
  snapshots.push(delivered(squashedHead, git(root, "rev-parse", "HEAD~1"), git(root, "rev-parse", "HEAD")));
  // An annotated main commit that does not carry the delivery.
  git(root, "switch", "-qc", "unrelated", "main");
  const unrelatedHead = commit("unrelated-delivery.txt", "never merged\n");
  git(root, "switch", "-q", "main");
  const unrelatedTarget = commit("main-only.txt", "main only\n");
  snapshots.push(delivered(unrelatedHead, baseline, unrelatedTarget));
  // A merge that exists but never reached the target branch.
  git(root, "switch", "-qc", "side", "main");
  git(root, "switch", "-qc", "side-delivery", "side");
  const sideHead = commit("side.txt", "side\n");
  git(root, "switch", "-q", "side");
  git(root, "merge", "-q", "--no-ff", "-m", "merge side", "side-delivery");
  snapshots.push(delivered(sideHead, baseline, git(root, "rev-parse", "HEAD")));
  git(root, "switch", "-q", "main");
  const lastMerge = git(root, "rev-parse", "HEAD~0");
  snapshots.push(
    delivered(unrelatedHead, baseline, "1".repeat(40)), // annotated merge commit is unknown
    delivered("2".repeat(40), baseline, lastMerge), // the frozen delivery commit is unavailable
    delivered(unrelatedHead, baseline), // no merge annotation yet
  );
  const projection = {
    getEntity: () => ({ value: { delivery: { ...INITIAL_SETTINGS_V1.delivery, targetRef: "refs/heads/main" } } }),
    readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
  } as unknown as TaskProjectionQueries;
  return { root, projection, snapshots };
}
