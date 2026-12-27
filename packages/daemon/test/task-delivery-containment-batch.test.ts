// harness-test-tier: contract
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import test from "node:test";
import { deliveryRepository } from "./fixtures/task-delivery-repository.ts";
import { readCompletionDeliveryBasis } from "@harness-anything/application/internal/queries/task-completion-read.ts";
import {
  resolveCompletionDeliveryStatusAsync,
  resolveDeliveryMapBounded,
} from "../src/daemon-host/task-delivery-containment-async.ts";

/** Every child process this test process starts while `work` runs. */
async function countingProcesses<T>(
  work: () => Promise<T>,
): Promise<{ readonly value: T; readonly processes: number }> {
  let processes = 0;
  const count = () => {
    processes += 1;
  };
  subscribe("child_process", count);
  try {
    return { value: await work(), processes };
  } finally {
    unsubscribe("child_process", count);
  }
}

function page({ root, projection, snapshots }: ReturnType<typeof deliveryRepository>) {
  return snapshots.map((snapshot, index) => ({
    id: String(index),
    rootDir: root,
    basis: readCompletionDeliveryBasis(projection, snapshot, root),
  }));
}

/** Rows settle in whatever order their probes finish; the verdicts are compared by row. */
const inRowOrder = <T>(statuses: ReadonlyMap<string, T>): readonly T[] =>
  [...statuses.entries()].sort(([a], [b]) => Number(a) - Number(b)).map(([, status]) => status);

const freshCache = () => ({ hasCommit: {}, isAncestor: {}, rawAncestor: {} }),
  readPage = (items: ReturnType<typeof page>) =>
    countingProcesses(() => resolveDeliveryMapBounded(items, ({ id }) => id, freshCache()));

test("a page read by the host gives every delivery verdict the per-row live probes give", async (t) => {
  const items = page(deliveryRepository(t, 6)),
    live = [];
  // The page is read first, so the live answers below cannot have warmed what it reuses.
  const batched = await readPage(items);
  for (const { rootDir, basis } of items) live.push(await resolveCompletionDeliveryStatusAsync(rootDir, basis));
  assert.deepEqual(inRowOrder(batched.value), live);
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
});

test("a host page's Git process count does not grow with its merged rows", async (t) => {
  const small = page(deliveryRepository(t, 4)),
    largeRepository = deliveryRepository(t, 24),
    large = page(largeRepository),
    smallRead = await readPage(small),
    largeRead = await readPage(large);
  assert.equal(largeRead.processes, smallRead.processes, "20 more merged rows must not add Git processes");

  // Positive control: the same rows judged one at a time ask Git for each of them.
  const perRow = page(deliveryRepository(t, 24)),
    alone = await countingProcesses(async () => {
      for (const { rootDir, basis } of perRow) await resolveCompletionDeliveryStatusAsync(rootDir, basis);
    });
  assert.ok(alone.processes >= 24 * 4, `per-row probes ask Git per row, saw ${alone.processes}`);
});

test("a second read of the page reuses settled commit relations and still asks where the target points", async (t) => {
  const items = page(deliveryRepository(t, 4)),
    first = await readPage(items),
    second = await readPage(items);
  assert.deepEqual(inRowOrder(second.value), inRowOrder(first.value));
  assert.ok(second.processes < first.processes, `second read ${second.processes}, first ${first.processes}`);
  assert.ok(second.processes >= 2, "the movable target branch is read again on every page");
});
