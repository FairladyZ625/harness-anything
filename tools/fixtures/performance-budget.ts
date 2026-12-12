import assert from "node:assert/strict";

function isPullRequestEvent(event: string | undefined): boolean {
  return event === "pull_request" || event === "pull_request_target" || event === "merge_group";
}

export function performanceBudgetsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const event = env.GITHUB_EVENT_NAME;
  if (isPullRequestEvent(event)) return false;
  return event === "schedule" || event === "workflow_dispatch" || env.HA_ENFORCE_PERF_TIMING === "1";
}

export function assertPerformanceBudget(
  value: number,
  limit: number,
  message: string,
  inclusive = false,
  explicitlyEnabled = false,
): void {
  if (!isPullRequestEvent(process.env.GITHUB_EVENT_NAME) && (performanceBudgetsEnabled() || explicitlyEnabled)) {
    assert.ok(inclusive ? value <= limit : value < limit, message);
  }
}
