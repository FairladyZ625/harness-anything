// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  INITIAL_SETTINGS_V1,
  effectiveCloseoutGates,
  reduceTaskEvent,
  type TaskLifecycleSnapshot,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { localGitObjectRefStore } from "@harness-anything/storage";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { repoCellTaskQueryJudgmentsFor } from "../src/daemon-host/repo-cell.ts";
import { readCompletionDeliveryStatus } from "../src/daemon-host/task-completion-read.ts";
import { requestGitFacts } from "../src/daemon-host/task-git-fact-batch.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(root: string, ...args: string[]): string {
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
function delivered(commitSha: string, baseline: string, mergeSha?: string): TaskLifecycleSnapshot {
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
function deliveryRepository(t: { after: (fn: () => void) => void }, merged: number) {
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

function batchedDeliveries(
  projection: TaskProjectionQueries,
  snapshots: readonly TaskLifecycleSnapshot[],
  root: string,
) {
  const facts = requestGitFacts(),
    before = localGitObjectRefStore.processCount();
  facts.prefetch(
    snapshots.map((snapshot) => (probe) => readCompletionDeliveryStatus(projection, snapshot, root, probe)),
  );
  const statuses = snapshots.map((snapshot) => readCompletionDeliveryStatus(projection, snapshot, root, facts.probe));
  return { statuses, processes: localGitObjectRefStore.processCount() - before };
}

test("a page's batched Git facts give every delivery verdict the live per-row probes give", (t) => {
  const { root, projection, snapshots } = deliveryRepository(t, 6);
  const liveBefore = localGitObjectRefStore.processCount(),
    live = snapshots.map((snapshot) => readCompletionDeliveryStatus(projection, snapshot, root)),
    liveProcesses = localGitObjectRefStore.processCount() - liveBefore,
    batched = batchedDeliveries(projection, snapshots, root);

  assert.deepEqual(batched.statuses, live);
  // Each shape is present, so equality covers every branch of the merge judgment.
  assert.deepEqual(
    live.map(({ merged, deliveryIssue }) => `${String(merged)}:${deliveryIssue ?? "-"}`),
    [
      ...Array.from({ length: 6 }, () => "true:-"),
      "true:-",
      "true:-",
      "false:delivery-not-contained",
      "false:merge-not-on-target",
      "null:-",
      "null:delivery-evidence-unavailable",
      "null:-",
    ],
  );
  assert.ok(
    batched.processes * 3 < liveProcesses,
    `batched facts ${batched.processes} processes, live ${liveProcesses}`,
  );
});

test("a page's Git process count does not grow with its row count", (t) => {
  const small = deliveryRepository(t, 4),
    large = deliveryRepository(t, 24),
    smallBatch = batchedDeliveries(small.projection, small.snapshots, small.root),
    largeBatch = batchedDeliveries(large.projection, large.snapshots, large.root);
  assert.equal(largeBatch.processes, smallBatch.processes, "20 more merged rows must not add Git processes");

  // Positive control: the per-row live path (the pre-batch read) grows with every merged row.
  const before = localGitObjectRefStore.processCount();
  for (const snapshot of large.snapshots) readCompletionDeliveryStatus(large.projection, snapshot, large.root);
  assert.ok(localGitObjectRefStore.processCount() - before >= 24 * 4, "live probes ask Git per row");
});

test("the read judgments answer closeout from the prepared facts with the per-row verdict", (t) => {
  const { root, projection, snapshots } = deliveryRepository(t, 3),
    perRow = repoCellTaskQueryJudgmentsFor(projection),
    perRowBefore = localGitObjectRefStore.processCount(),
    expected = snapshots.map((snapshot) => perRow.closeout(snapshot, undefined, undefined, undefined, root)),
    perRowProcesses = localGitObjectRefStore.processCount() - perRowBefore,
    prepared = repoCellTaskQueryJudgmentsFor(projection);
  prepared.prepareCloseout!(snapshots, root);
  const before = localGitObjectRefStore.processCount(),
    verdicts = snapshots.map((snapshot) => prepared.closeout(snapshot, undefined, undefined, undefined, root));
  assert.ok(perRowProcesses >= snapshots.length, "without preparation each row asks Git");
  assert.equal(localGitObjectRefStore.processCount() - before, 0, "closeout reads the prepared facts");
  assert.deepEqual(verdicts, expected);
});
