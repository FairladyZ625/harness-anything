import assert from "node:assert/strict";

export function performanceBudgetsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const event = env.GITHUB_EVENT_NAME;
  if (event === "pull_request" || event === "pull_request_target" || event === "merge_group") return false;
  return event === "schedule" || event === "workflow_dispatch" || env.HA_ENFORCE_PERF_TIMING === "1";
}

export function assertPerformanceBudget(
  value: number,
  limit: number,
  message: string,
  inclusive = false,
  explicitlyEnabled = false,
): void {
  if (performanceBudgetsEnabled() || explicitlyEnabled) assert.ok(inclusive ? value <= limit : value < limit, message);
}
