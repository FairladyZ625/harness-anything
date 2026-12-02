import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import type { SquadRunAction } from "./cli-types.ts";
import type { ThinCommand } from "./cli/thin-command.ts";
import { runCommandThroughDaemon } from "./daemon/client.ts";
import { detachedWaitGuidance, waitForSquadRun } from "./cli-runtime-wait.ts";

export const SQUAD_RUN_DEPRECATION_WARNING =
  "WARNING: `ha squad run` is deprecated and scheduled for removal; use `ha agent run <commander> --task <task-id> --thread` with `ha runtime steer` / `ha runtime report` / `ha runtime collect` instead.";

export async function runSquadRun(command: ThinCommand, writeActivity: (text: string) => void): Promise<JsonObject> {
  writeActivity(`${SQUAD_RUN_DEPRECATION_WARNING}\n`);
  const action = command.action as SquadRunAction;
  const spawned = await runCommandThroughDaemon({
    ...command,
    method: "repo.task.run",
    action,
  });
  if (spawned.ok !== true || typeof spawned.squadRunId !== "string") return spawned;
  if (action.detach === true) {
    const nextAction = `ha squad status ${spawned.squadRunId} --wait`;
    return {
      ...spawned,
      deprecated: true,
      deprecationWarning: SQUAD_RUN_DEPRECATION_WARNING,
      nextAction,
      summary: `${SQUAD_RUN_DEPRECATION_WARNING}\n${String(spawned.summary)}\n${detachedWaitGuidance(nextAction, action.taskId, true)}`,
    };
  }
  const awaited = await waitForSquadRun(command, spawned.squadRunId);
  return {
    ...awaited,
    deprecated: true,
    deprecationWarning: SQUAD_RUN_DEPRECATION_WARNING,
  };
}
