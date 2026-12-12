import type { SettingsV1 } from "@harness-anything/kernel";

export interface ReviewRoutingNode {
  readonly nodeId: string;
  readonly connected: boolean;
  readonly reviewAllowed: boolean;
  readonly enabledInstances: readonly string[];
}

export function listReviewRoutingNodes(
  settings: SettingsV1,
  nodes: readonly ReviewRoutingNode[],
  excludedNodeId?: string,
): readonly ReviewRoutingNode[] {
  const routing = settings.reviewRouting;
  if (!routing) return [];
  return routing.allowedReviewerNodes.flatMap((nodeId) => {
    const node = nodes.find((candidate) => candidate.nodeId === nodeId);
    if (
      !node ||
      !node.reviewAllowed ||
      node.nodeId === excludedNodeId ||
      (routing.defaultInstance !== undefined && !node.enabledInstances.includes(routing.defaultInstance))
    )
      return [];
    return [node];
  });
}

export function selectReviewRoutingNode(
  settings: SettingsV1,
  nodes: readonly ReviewRoutingNode[],
  excludedNodeId?: string,
): { readonly nodeId: string; readonly connected: boolean } | null {
  const eligible = listReviewRoutingNodes(settings, nodes, excludedNodeId),
    target = eligible.find((node) => node.connected) ?? eligible[0];
  return target ? { nodeId: target.nodeId, connected: target.connected } : null;
}
