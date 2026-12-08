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
  if (!routing || routing.allowedReviewerNodes.length === 0) return null;
  const eligibleNode = (nodeId: string): ReviewRoutingNode | undefined => {
    const node = nodes.find((candidate) => candidate.nodeId === nodeId);
    return node &&
      node.reviewAllowed &&
      node.nodeId !== excludedNodeId &&
      (!routing.defaultInstance || node.enabledInstances.includes(routing.defaultInstance))
      ? node
      : undefined;
  };
  for (const nodeId of routing.allowedReviewerNodes) {
    const node = eligibleNode(nodeId);
    if (node?.connected) return { nodeId: node.nodeId, connected: true };
  }
  for (const nodeId of routing.allowedReviewerNodes) {
    const node = eligibleNode(nodeId);
    if (node) return { nodeId: node.nodeId, connected: false };
  }
  return null;
}
