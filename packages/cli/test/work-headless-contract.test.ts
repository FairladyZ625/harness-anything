// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { cliCapabilities } from "../src/cli/thin-command-help.ts";
import { parseThinCommand, renderThinHelp } from "../src/cli/thin-command.ts";

test("Work receipt and watch are discoverable read-only CLI contracts", () => {
  const args = ["work", "receipt", "work-1", "--json"];
  const receipt = parseThinCommand(args);
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  if (!receipt.ok) return;
  assert.equal(receipt.command.method, "repo.task.read");
  assert.deepEqual(receipt.command.action, { kind: "work-receipt", taskId: "work-1" });
  assert.equal(receipt.command.json, true);

  const watch = parseThinCommand([
    "work",
    "watch",
    "work-1",
    "--ndjson",
    "--once",
    "--timeout-ms",
    "0",
    "--interval-ms",
    "100",
  ]);
  assert.equal(watch.ok, true, JSON.stringify(watch));
  if (!watch.ok) return;
  assert.equal(watch.command.method, "repo.task.read");
  assert.deepEqual(watch.command.action, { kind: "work-watch", taskId: "work-1" });
  assert.deepEqual(watch.command.workWatch, { once: true, timeoutMs: 0, intervalMs: 100 });

  assert.equal(parseThinCommand(["work", "watch", "work-1"]).ok, false);
  assert.equal(parseThinCommand(["work", "watch", "work-1", "--ndjson", "--interval-ms", "0"]).ok, false);
  assert.equal(parseThinCommand(["work", "watch", "work-1", "--ndjson", "--timeout-ms", "9007199254740992"]).ok, false);
  assert.equal(parseThinCommand(["work", "receipt"]).ok, false);
  assert.match(renderThinHelp([], "work"), /ha work receipt <work-id>/u);
  assert.match(renderThinHelp([], "work"), /ha work watch <work-id> --ndjson.*--once.*--timeout-ms.*--interval-ms/u);
  assert.ok(cliCapabilities.work?.includes("work-receipt"));
  assert.ok(cliCapabilities.work?.includes("work-watch"));
});

test("Work watcher emits one valid snapshot for once mode and releases without timers", async () => {
  const { runWorkWatch } = await import("../src/cli-work-watch.ts");
  const command = parseThinCommand(["work", "watch", "work-1", "--ndjson", "--once"]);
  assert.equal(command.ok, true);
  if (!command.ok) return;
  const output: string[] = [],
    originalLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.map(String).join(" "));
  let reads = 0;
  let exitCode: number;
  try {
    exitCode = await runWorkWatch(command.command, undefined, async () => {
      reads += 1;
      return {
        ok: true,
        schema: "work-watch-snapshot/v1",
        work: { taskId: "work-1", settled: true },
        tasks: [],
        sourceRevision: 3,
      };
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(exitCode, 0);
  assert.equal(reads, 1);
  assert.equal(output.length, 1);
  assert.equal(JSON.parse(output[0]!).type, "snapshot");
});

test("Work watcher emits changed task delta, settlement and timeout frames", async () => {
  const { runWorkWatch } = await import("../src/cli-work-watch.ts");
  const command = parseThinCommand(["work", "watch", "work-1", "--ndjson", "--timeout-ms", "10"]);
  assert.equal(command.ok, true);
  if (!command.ok) return;
  const frames: Record<string, unknown>[] = [];
  let reads = 0;
  const snapshots = [
    {
      ok: true,
      schema: "work-watch-snapshot/v1",
      work: { taskId: "work-1", settled: false },
      tasks: [
        {
          taskId: "task-1",
          status: "active",
          dispatchStatus: "queued",
          latestReviewVerdict: null,
          updatedAt: "first",
        },
      ],
      sourceRevision: 3,
    },
    { ok: true, schema: "canonical-event-page/v1", events: [{ workspaceRevision: 4 }], sourceRevision: 4 },
    {
      ok: true,
      schema: "work-watch-snapshot/v1",
      work: { taskId: "work-1", settled: false },
      tasks: [
        {
          taskId: "task-1",
          status: "active",
          dispatchStatus: "queued",
          latestReviewVerdict: null,
          updatedAt: "unrelated-update",
        },
      ],
      sourceRevision: 4,
    },
    { ok: true, schema: "canonical-event-page/v1", events: [{ workspaceRevision: 5 }], sourceRevision: 5 },
    {
      ok: true,
      schema: "work-watch-snapshot/v1",
      work: { taskId: "work-1", settled: false },
      tasks: [
        {
          taskId: "task-1",
          status: "active",
          dispatchStatus: "running",
          latestReviewVerdict: null,
          updatedAt: "dispatch-change",
        },
      ],
      sourceRevision: 5,
    },
    { ok: true, schema: "canonical-event-page/v1", events: [{ workspaceRevision: 6 }], sourceRevision: 6 },
    {
      ok: true,
      schema: "work-watch-snapshot/v1",
      work: { taskId: "work-1", settled: false },
      tasks: [
        {
          taskId: "task-1",
          status: "active",
          dispatchStatus: "running",
          latestReviewVerdict: "approved",
          updatedAt: "review-change",
        },
      ],
      sourceRevision: 6,
    },
    { ok: true, schema: "canonical-event-page/v1", events: [{ workspaceRevision: 7 }], sourceRevision: 7 },
    {
      ok: true,
      schema: "work-watch-snapshot/v1",
      work: { taskId: "work-1", settled: true },
      tasks: [
        {
          taskId: "task-1",
          status: "done",
          dispatchStatus: "completed",
          latestReviewVerdict: "approved",
        },
      ],
      sourceRevision: 7,
    },
  ];
  const exitCode = await runWorkWatch(
    command.command,
    (frame) => frames.push(frame),
    async () => snapshots[reads++] as never,
    () => 1_000,
  );
  assert.equal(exitCode, 0);
  assert.deepEqual(
    frames.map(({ type }) => type),
    ["snapshot", "task_delta", "task_delta", "task_delta", "work_settled"],
  );

  const timeoutCommand = parseThinCommand(["work", "watch", "work-1", "--ndjson", "--timeout-ms", "0"]);
  assert.equal(timeoutCommand.ok, true);
  if (!timeoutCommand.ok) return;
  const timed: Record<string, unknown>[] = [];
  assert.equal(
    await runWorkWatch(
      timeoutCommand.command,
      (frame) => timed.push(frame),
      async () => snapshots[0] as never,
      () => 1_000,
    ),
    0,
  );
  assert.deepEqual(
    timed.map(({ type }) => type),
    ["snapshot", "timeout"],
  );
});
