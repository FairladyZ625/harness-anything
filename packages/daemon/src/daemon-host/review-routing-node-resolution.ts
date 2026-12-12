import type { SettingsV1 } from "@harness-anything/kernel";
import { writeSourceNodeId } from "@harness-anything/kernel/internal/domain/write-source.ts";
import { listReviewRoutingNodes } from "@harness-anything/application/internal/commands/review-routing.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import type { RepoCellBinding } from "./repo-cell-types.ts";

export async function resolveReviewRoutingBinding(
  context: Pick<DaemonHostApiContext, "authorizationCenter" | "fleetCenter">,
  settings: SettingsV1,
  serverBinding: RepoCellBinding,
): Promise<RepoCellBinding> {
  const routing = settings.reviewRouting,
    center =
      routing?.allowedReviewerNodes.length && context.authorizationCenter ? await context.authorizationCenter() : null;
  if (routing?.allowedReviewerNodes.length) serverBinding = { ...serverBinding, reviewRoutingRequired: true };
  if (routing?.allowedReviewerNodes.length && center && context.fleetCenter) {
    const [registered, sessions] = await Promise.all([
        center.provider.readNodes(center.accessToken),
        Promise.resolve(context.fleetCenter.status().nodeSessions),
      ]),
      sessionByNode = new Map(sessions.map((session) => [session.nodeId, session] as const)),
      nodes = routing.allowedReviewerNodes.flatMap((nodeId) => {
        const registeredNode = registered.find((node) => node.nodeId === nodeId),
          session = sessionByNode.get(nodeId),
          forbidden = registeredNode?.limits?.forbiddenActions.includes("task-review-execution") ?? false;
        return registeredNode && !forbidden
          ? [
              {
                nodeId,
                connected: session?.connected === true,
                reviewAllowed: !forbidden,
                enabledInstances: (session?.runtimeInstances ?? [])
                  .filter((instance) => instance.enabled)
                  .map((instance) => instance.instanceId),
              },
            ]
          : [];
      }),
      eligible = listReviewRoutingNodes(settings, nodes, writeSourceNodeId(serverBinding.source) ?? undefined),
      online = eligible.filter((node) => node.connected),
      target = online[0] ?? eligible[0];
    if (target)
      serverBinding = {
        ...serverBinding,
        onlineReviewerNodeIds: online.map((node) => node.nodeId),
        reviewRoutingTarget: {
          nodeId: target.nodeId,
          ...(routing.defaultAgent ? { agentId: routing.defaultAgent } : {}),
          ...(routing.defaultInstance ? { instanceId: routing.defaultInstance } : {}),
          online: target.connected,
        },
      };
  }
  return serverBinding;
}
