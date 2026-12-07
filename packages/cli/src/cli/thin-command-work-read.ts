import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { accepted, nonEmpty, readFlags, rejected } from "./thin-command-flags.ts";
import { projectFlags } from "./thin-command-projection.ts";
import type { ProtocolCommand, ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";

export function parseWorkRead(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const hasTaskId = route.id !== "work-list",
    taskId = hasTaskId ? args[2] : undefined;
  if (hasTaskId && !nonEmpty(taskId))
    return rejected("missing_field", `work root task id is required: ha work ${route.id.slice(5)} <work-id>.`, json);
  const f = readFlags(route.id, args.slice(hasTaskId ? 3 : 2), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  if (route.id === "work-watch") {
    for (const [flag, maximum] of [
      ["--timeout-ms", 86_400_000],
      ["--interval-ms", 25_000],
    ] as const) {
      const value = f.one.get(flag);
      if (
        value !== undefined &&
        (!/^(?:0|[1-9][0-9]*)$/u.test(value) ||
          !Number.isSafeInteger(Number(value)) ||
          Number(value) > maximum ||
          (flag === "--interval-ms" && Number(value) === 0))
      )
        return rejected(
          "invalid_field",
          `${flag} must be ${flag === "--interval-ms" ? "between 1 and 25000" : "a nonnegative safe integer up to 86400000"}.`,
          json,
        );
    }
  }
  const parsed = accepted(
    rootDir,
    repoId,
    json,
    {
      kind: route.id,
      ...(taskId === undefined ? {} : { taskId }),
      ...projectFlags(route.id, f),
      ...(f.booleans.has("--all") ? { all: true } : {}),
    },
    route.method,
  );
  if (!parsed.ok || route.id !== "work-watch") return parsed;
  const {
    once: _once,
    ndjson: _ndjson,
    timeoutMs: _timeoutMs,
    intervalMs: _intervalMs,
    ...action
  } = parsed.command.action;
  return {
    ok: true,
    command: {
      ...parsed.command,
      action: { ...action, kind: "work-watch", taskId },
      workWatch: {
        once: f.booleans.has("--once"),
        ...(f.one.has("--timeout-ms") ? { timeoutMs: Number(f.one.get("--timeout-ms")) } : {}),
        ...(f.one.has("--interval-ms") ? { intervalMs: Number(f.one.get("--interval-ms")) } : {}),
      },
    },
  };
}
