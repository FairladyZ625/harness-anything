import { requestDaemonJsonRpcAt } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { resolveLocalDaemonTarget } from "@harness-anything/daemon/internal/client/local-daemon-target";
import type { DaemonGuiReadResultMap } from "@harness-anything/daemon/internal/protocol/daemon-protocol-results";
import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { daemonOption } from "./control-support.ts";

// `ha daemon fleet status`: the center-side read of the whole fleet. It calls the same
// repo.fleet.overview.read the Collaboration page renders, so CLI and GUI share one read
// model — this module only lays the daemon's honest three-state fields out as text.
type FleetOverview = DaemonGuiReadResultMap["repo.fleet.overview.read"];
type FleetNode = FleetOverview["nodes"][number];
type FleetFieldState = FleetNode["owner"];

export async function runDaemonFleetStatus(
  argv: readonly string[],
  userRoot: string,
  daemonId: string,
): Promise<JsonObject> {
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--json" || !flag.startsWith("--")) continue;
    if (
      !["--root", "--repo", "--user-root", "--daemon-id"].includes(flag) ||
      !argv[index + 1] ||
      argv[index + 1]!.startsWith("--")
    )
      throw Object.assign(new Error(`Invalid fleet status option ${flag}; use ha daemon fleet status --help.`), {
        code: "invalid_field",
      });
    index += 1;
  }
  const target = await resolveLocalDaemonTarget({
    rootDir: daemonOption(argv, "--root") ?? process.cwd(),
    repoIdOverride: daemonOption(argv, "--repo"),
    userRoot,
    daemonId,
  });
  return requestDaemonJsonRpcAt(target.socketPath, "repo.fleet.overview.read", { repo: { repoId: target.repoId } }, 75);
}

export function renderDaemonFleetStatus(result: JsonObject): string {
  const overview = result as unknown as FleetOverview;
  const lines = [
    `fleet overview repo=${overview.repoId} mode=${overview.mode} generated=${overview.generatedAt}`,
    `center daemon=${overview.center.daemonId} version=${overview.center.version} commit=${overview.center.commitSha ?? "unknown"} started=${overview.center.startedAt} revision=${overview.centerRevision ?? "unavailable"}`,
  ];
  for (const node of overview.nodes) lines.push(...renderNodeLines(node, overview.center));
  if (overview.nodes.some((node) => needsFleetUpgrade(node.lastFailure)))
    lines.push(
      "",
      "WARNING Fleet protocol or event shape is incompatible. Upgrade the edge node with ha edge upgrade (and update the center if behind).",
    );
  lines.push("", `links ${overview.links.length}`);
  for (const link of overview.links)
    lines.push(
      `  ${link.nodeId} state=${link.state} lag=${link.lagRevisions}rev ackedAt=${link.ackedAt ?? "never"} centerRevision=${link.centerRevision}`,
    );
  lines.push("", `events ${overview.events.length} (window; attribution=current-lease)`);
  for (const event of overview.events.slice(0, 20))
    lines.push(
      `  ${event.occurredAt} rev=${event.workspaceRevision} ${event.type}${event.taskId === null ? "" : ` task=${event.taskId}`} -> ${event.nodeId}`,
    );
  if (overview.events.length > 20) lines.push(`  ... ${overview.events.length - 20} more`);
  if (overview.notes.length > 0) lines.push("", `notes ${overview.notes.join(" | ")}`);
  if (overview.warnings.length > 0) lines.push("", `warnings ${overview.warnings.join(" | ")}`);
  return lines.join("\n");
}

function needsFleetUpgrade(failure: FleetNode["lastFailure"]): boolean {
  return failure.kind === "value" && /^(?:edge_upgrade_required|protocol_version_unsupported)\s/u.test(failure.text);
}

// One node block: identity, build, online, what it holds now, sync progress, watch, last failure.
function renderNodeLines(node: FleetNode, center: FleetOverview["center"]): string[] {
  return [
    "",
    `node ${node.nodeId} role=${node.role}`,
    `  owner ${field(node.owner)}`,
    `  ${node.role === "center" ? `daemon ${center.daemonId} version=${center.version} commit=${center.commitSha ?? "unknown"}` : `build ${field(node.build)}`}`,
    node.role === "center" ? "  online running (center daemon process)" : `  online ${field(node.online)}`,
    ...renderLeaseLines(node.leases),
    `  reason ${node.replicaReason}`,
    renderSyncLine(node),
    `  watch ${field(node.watch)}`,
    `  lastFailure ${field(node.lastFailure)}`,
    ...(typeof node.pendingCancelCount === "number" ? [`  runtime-cancel backlog ${node.pendingCancelCount}`] : []),
  ];
}

// What the node is doing now: every held lease, or the honest reason the list cannot be shown.
function renderLeaseLines(leases: FleetNode["leases"]): string[] {
  if ("redacted" in leases) return [`  doing leases redacted (${leases.redacted})`];
  if (leases.length === 0) return ["  doing no task leases"];
  const lines = [`  doing ${leases.length} lease(s)`];
  for (const lease of leases) {
    const runningForMs = lease.runningForMs;
    const idleForMs = lease.idleForMs;
    const cancelRequestedAt = lease.cancelRequestedAt;
    lines.push(
      `    task ${lease.taskId} "${lease.title ?? "untitled"}" status=${lease.coordinationStatus}` +
        ` phase=${lease.phase ?? "unavailable"} person=${lease.personId ?? "unavailable"}` +
        `${lease.agentId === null ? "" : ` agent=${lease.agentLabel ?? lease.agentId}`}` +
        `${lease.runtimeSessionId === null ? "" : ` session=${lease.runtimeSessionId}`}` +
        `${lease.startedAt === null ? "" : ` started=${lease.startedAt}`}` +
        `${typeof runningForMs === "number" ? ` runningForMs=${runningForMs}` : ""}` +
        `${typeof idleForMs === "number" ? ` idleForMs=${idleForMs}` : ""}` +
        `${typeof cancelRequestedAt === "string" ? ` cancelRequestedAt=${cancelRequestedAt}` : ""}` +
        `${lease.dispatchStatus === null ? "" : ` dispatch=${lease.dispatchStatus}`}`,
    );
  }
  return lines;
}

// Sync progress against the center's current revision; a missing replica row is stated here and
// explained once on the `reason` line above, never quoted as a second code.
function renderSyncLine(node: FleetNode): string {
  if (node.replica === null) return "  sync no replica row";
  return (
    `  sync view=${node.replica.viewId} ack=${node.replica.ackRevision ?? "never-acked"} center=${node.replica.centerRevision} lag=${node.replica.lagRevisions}rev` +
    ` commits=${node.replica.ackSequence ?? "never-acked"}/${node.replica.centerSequence} lagCommits=${node.replica.lagCommits ?? "unknown"}` +
    ` ackedAt=${node.replica.ackedAt ?? "never"} delivery=${node.replica.delivery} stream=${node.replica.connected ? "connected" : "disconnected"}`
  );
}

function field(state: FleetFieldState): string {
  if (state.kind === "value") return state.text;
  return state.kind === "redacted" ? `redacted (${state.reason})` : `unavailable (${state.reason})`;
}
