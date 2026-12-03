// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskLifecycleSnapshot, TaskProjectionQueries } from "@harness-anything/kernel";
import { localGitObjectRefStore } from "@harness-anything/storage";
import { deliveryRepository } from "./fixtures/task-delivery-repository.ts";
import { repoCellTaskQueryJudgmentsFor } from "../src/daemon-host/repo-cell.ts";
import { readCompletionDeliveryStatus } from "../src/daemon-host/task-completion-read.ts";
import { requestGitFacts } from "../src/daemon-host/task-git-fact-batch.ts";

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
