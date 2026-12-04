import type { TrustedScheduleSpawn } from "./runtime-spawn-types.ts";
import type { AgentPermissionMode } from "@harness-anything/kernel/internal/domain/agent-squad-schema.ts";
import { resolveScheduledPermissionMode } from "@harness-anything/kernel";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import path from "node:path";

export function scheduledRuntimePayload(
  rootDir: string,
  scheduled: TrustedScheduleSpawn,
  agentPermissionMode?: AgentPermissionMode,
): JsonObject {
  const scheduledPermissionMode = resolveScheduledPermissionMode({
    ...(agentPermissionMode === undefined ? {} : { agentPermissionMode }),
    scheduleDefault: "bypass",
  });
  return {
    agentId: scheduled.agentId,
    prompt: scheduled.mission,
    dispatchKey: `${scheduled.scheduleId}:${scheduled.occurrenceId}:${scheduled.claimFence}`,
    cwd:
      scheduled.cwd === rootDir
        ? { scope: "repo-root" }
        : { scope: "repo-relative", path: path.relative(rootDir, scheduled.cwd) },
    ...(scheduled.effort ? { effort: scheduled.effort } : {}),
    ...(scheduled.fast === undefined ? {} : { fast: scheduled.fast }),
    // Honor declared Agent ceilings; only undeclared scheduled Agents take the headless bypass default.
    ...(agentPermissionMode === undefined ? { permissionMode: scheduledPermissionMode } : {}),
  } as JsonObject;
}
