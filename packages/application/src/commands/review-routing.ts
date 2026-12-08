import type { SettingsV1 } from "@harness-anything/kernel";

export interface ReviewRoutingNode {
  readonly nodeId: string;
  readonly connected: boolean;
  readonly reviewAllowed: boolean;
  readonly enabledInstances: readonly string[];
}

/** Select the first eligible node in the repository's explicit reviewer allowlist. */
export function selectReviewRoutingNode(
  settings: SettingsV1,
  nodes: readonly ReviewRoutingNode[],
  excludedNodeId?: string,
): { readonly nodeId: string; readonly connected: boolean } | null {
  const routing = settings.reviewRouting;
  if (!routing) return null;
  let offline: ReviewRoutingNode | undefined;
  for (const nodeId of routing.allowedReviewerNodes) {
    const node = nodes.find((candidate) => candidate.nodeId === nodeId);
    if (
      !node ||
      !node.reviewAllowed ||
      node.nodeId === excludedNodeId ||
      (routing.defaultInstance !== undefined && !node.enabledInstances.includes(routing.defaultInstance))
    )
      continue;
    if (node.connected) return { nodeId: node.nodeId, connected: true };
    offline ??= node;
  }
  return offline ? { nodeId: offline.nodeId, connected: false } : null;
}
