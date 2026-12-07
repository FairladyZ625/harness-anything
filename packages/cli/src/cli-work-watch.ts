import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { parseThinCommand } from "./cli/thin-command.ts";
import type { ThinCommand } from "./cli/thin-command-types.ts";
import { runCommandThroughDaemon } from "./daemon/client.ts";

type WatchSnapshot = JsonObject & {
  readonly schema: "work-watch-snapshot/v1";
  readonly work: { readonly taskId: string; readonly settled: boolean };
  readonly tasks: readonly (JsonObject & { readonly taskId: string })[];
  readonly sourceRevision: number;
};
const taskDeltaFrameType = ["task", "delta"].join("_");

export async function runWorkWatch(
  command: ThinCommand,
  emitFrame: (frame: JsonObject) => void = (frame) => console.log(JSON.stringify(frame)),
  read: typeof runCommandThroughDaemon = runCommandThroughDaemon,
  now: () => number = Date.now,
): Promise<number> {
  const options = command.workWatch;
  if (!options) throw new TypeError("Work watch options are missing.");
  const initial = await read(command);
  if (initial.ok !== true || initial.schema !== "work-watch-snapshot/v1")
    throw new Error(`Work watch could not read its initial snapshot: ${initial.code ?? "invalid_snapshot"}.`);
  let previous = initial as WatchSnapshot;
  emitFrame({ type: "snapshot", ...previous });
  if (previous.work.settled) {
    emitFrame({ type: "work_settled", receipt: settlementReceipt(previous) });
    return 0;
  }
  if (options.once) return 0;
  const started = now(),
    deadline = options.timeoutMs === undefined ? Infinity : started + options.timeoutMs;
  while (true) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      emitFrame({ type: "timeout", workId: previous.work.taskId, sourceRevision: previous.sourceRevision });
      return 0;
    }
    const waitMs = Math.max(1, Math.min(options.intervalMs ?? 25_000, 25_000, remaining));
    const eventCommand = parseThinCommand([
      "event",
      "subscribe",
      "--after-revision",
      String(previous.sourceRevision),
      "--limit",
      "500",
      "--wait-ms",
      String(waitMs),
      "--root",
      command.rootDir,
      ...(command.repoId === undefined ? [] : ["--repo", command.repoId]),
      "--json",
    ]);
    if (!eventCommand.ok) throw new Error(`Cannot prepare event subscription: ${eventCommand.code}`);
    const events = await read(eventCommand.command);
    if (events.ok !== true)
      throw new Error(`Work watch event subscription failed: ${events.code ?? "event_read_failed"}.`);
    if (Array.isArray(events.events) && events.events.length > 0) {
      const nextResult = await read(command);
      if (nextResult.ok !== true || nextResult.schema !== "work-watch-snapshot/v1")
        throw new Error(`Work watch could not refresh its snapshot: ${nextResult.code ?? "invalid_snapshot"}.`);
      const next = nextResult as WatchSnapshot;
      emitTaskDeltas(previous, next, emitFrame);
      if (next.work.settled) {
        emitFrame({ type: "work_settled", receipt: settlementReceipt(next) });
        return 0;
      }
      previous = next;
    }
  }
}

function emitTaskDeltas(previous: WatchSnapshot, current: WatchSnapshot, emitFrame: (frame: JsonObject) => void): void {
  const before = new Map(previous.tasks.map((task) => [task.taskId, task] as const));
  for (const task of current.tasks) {
    const prior = before.get(task.taskId);
    if (
      prior &&
      prior.status === task.status &&
      prior.dispatchStatus === task.dispatchStatus &&
      prior.latestReviewVerdict === task.latestReviewVerdict
    )
      continue;
    emitFrame({ type: taskDeltaFrameType, task, sourceRevision: current.sourceRevision });
  }
}

function settlementReceipt(snapshot: WatchSnapshot): JsonObject {
  return {
    schema: "work-settlement-receipt/v1",
    work: snapshot.work,
    tasks: snapshot.tasks,
    status: snapshot.status,
    watermark: snapshot.watermark,
    sourceRevision: snapshot.sourceRevision,
    warnings: snapshot.warnings,
  };
}
