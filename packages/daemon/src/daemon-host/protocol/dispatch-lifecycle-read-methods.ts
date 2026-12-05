const dispatchLifecycleReadMethods = new Set([
  "repo.agentRuntime.overview",
  "repo.agentRuntime.sessions.read",
  "repo.projection.read",
  "repo.task.dispatches",
]);

export function isDispatchLifecycleReadMethod(method: string): boolean {
  return dispatchLifecycleReadMethods.has(method);
}
