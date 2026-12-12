import type { ResidentCeoHaCommandRiskTier } from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { daemonProtocolCommands } from "./daemon-protocol-commands.ts";

/**
 * Resident CEO risk tier for every registered HA protocol command.
 *
 * Every command — read, write and admin alike — must be named here explicitly with no implicit
 * `commandClass` fallback. `residentCeoHaCommandCatalogEntry` returns `riskTier: null` for
 * anything unlisted, so both the broker router and the authorization matrix deny it fail-closed,
 * and the coverage test compares this table against the full registry so no new command can land
 * without an explicit tier.
 */
const declaredResidentCeoRiskTiers: Readonly<Record<string, ResidentCeoHaCommandRiskTier>> = Object.freeze({
  // Pins, annotations and task lifecycle the daemon state machine already guards.
  "entity-pin": "operational",
  "entity-unpin": "operational",
  "task-pin": "operational",
  "task-unpin": "operational",
  "task-witness-run": "operational",
  "task-witness-rerun": "operational",
  "task-witness-claim": "high_impact_governance",
  "task-witness-settle": "high_impact_governance",
  "task-witness-revoke": "high_impact_governance",
  "task-settle": "high_impact_governance",
  "task-release": "operational",
  "task-declare-executor": "operational",
  "task-annotate": "operational",
  "task-attest": "high_impact_governance",
  "task-amend": "operational",
  "task-rename": "operational",
  "task-move": "operational",
  "task-contract-migrate": "high_impact_governance",
  "task-archive": "operational",
  "task-supersede": "operational",
  "task-delete": "high_impact_governance",
  "task-reopen": "operational",
  "task-create": "operational",
  "work-create": "operational",
  "task-assign": "operational",
  "task-unassign": "operational",
  "task-start": "operational",
  "task-transition": "operational",
  "task-submit": "operational",
  "task-review-execution": "high_impact_governance",
  "task-respond-review": "operational",
  "task-rework": "operational",
  "task-transfer-owner": "host_admin_forbidden",
  "task-review-consent": "high_impact_governance",
  "task-complete": "high_impact_governance",
  "task-escalate": "operational",
  "task-escalation-resolve": "high_impact_governance",
  "task-push": "high_impact_governance",
  "task-pr-rerun-failed": "operational",
  "task-pr-update-branch": "operational",
  "task-land": "high_impact_governance",
  "task-progress-append": "operational",
  "task-dispatch-review": "operational",
  "task-artifact-add": "operational",
  "task-rematerialize": "operational",
  // Todos, peers, channels.
  "todo-add": "operational",
  "todo-done": "operational",
  "todo-reopen": "operational",
  "todo-archive": "operational",
  "todo-relate": "operational",
  "todo-promote": "operational",
  "peer-ask": "operational",
  "peer-delegate": "operational",
  "peer-reply": "operational",
  "peer-promote": "operational",
  "peer-handoff": "operational",
  "peer-accept-handoff": "operational",
  "peer-takeover": "high_impact_governance",
  "peer-checkpoint": "operational",
  "channel-deliver": "high_impact_governance",
  "channel-send": "high_impact_governance",
  // Resident CEO self-management: stop/start are levers; config, approval and chat would let the
  // agent raise its own trust, approve its own proposals, or wake itself recursively.
  "ceo-start": "operational",
  "ceo-stop": "operational",
  "ceo-reset-session": "operational",
  "ceo-config": "host_admin_forbidden",
  "ceo-delegate": "host_admin_forbidden",
  "ceo-cancel": "host_admin_forbidden",
  "ceo-chat": "host_admin_forbidden",
  "ceo-approve": "host_admin_forbidden",
  "ceo-reject": "host_admin_forbidden",
  // Vertical kinds, entities, agents, squads.
  "vertical-kind-upsert": "high_impact_governance",
  "vertical-kind-publish-schema": "high_impact_governance",
  "vertical-kind-retire": "high_impact_governance",
  "entity-import": "operational",
  "entity-update": "operational",
  "entity-archive": "operational",
  "entity-delete": "high_impact_governance",
  "agent-install": "high_impact_governance",
  "agent-create": "high_impact_governance",
  "agent-update": "high_impact_governance",
  "agent-share": "high_impact_governance",
  "agent-unshare": "high_impact_governance",
  "agent-delete": "high_impact_governance",
  "agent-retire": "high_impact_governance",
  "agent-rollback": "high_impact_governance",
  "agent-assign": "operational",
  "agent-unassign": "operational",
  "squad-install": "high_impact_governance",
  "squad-delete": "high_impact_governance",
  "squad-assign": "operational",
  "squad-unassign": "operational",
  // Runtime control. A task-bound agent dispatch is operational; a taskless raw runtime or batch is
  // arbitrary execution on the host and stays forbidden.
  "agent-run": "operational",
  "runtime-run": "host_admin_forbidden",
  "runtime-batch": "host_admin_forbidden",
  "runtime-cancel": "operational",
  "runtime-steer": "operational",
  "runtime-report": "high_impact_governance",
  "runtime-incident-dismiss": "operational",
  "runtime-handoff-export": "high_impact_governance",
  "runtime-handoff-claim": "high_impact_governance",
  "runtime-handoff-revoke": "high_impact_governance",
  "runtime-instance-update": "operational",
  "runtime-instance-list": "read_only",
  "runtime-instance-show": "read_only",
  "runtime-instance-create": "host_admin_forbidden",
  "runtime-instance-delete": "host_admin_forbidden",
  "runtime-instance-login": "host_admin_forbidden",
  "runtime-instance-logout": "host_admin_forbidden",
  "runtime-instance-hosting-credential-set": "host_admin_forbidden",
  "runtime-instance-hosting-credential-unset": "host_admin_forbidden",
  // Schedules (internal claim/settle rows are runtime-owned and never brokered).
  "schedule-assign": "operational",
  "schedule-unassign": "operational",
  "schedule-create": "operational",
  "schedule-update": "operational",
  "schedule-delete": "operational",
  "schedule-enable": "operational",
  "schedule-disable": "operational",
  "schedule-run-now": "operational",
  "schedule-settle": "host_admin_forbidden",
  "schedule-claim": "host_admin_forbidden",
  "schedule-dispatch-link": "host_admin_forbidden",
  "schedule-missed": "host_admin_forbidden",
  // Documents, facts, knowledge base.
  "doc-sync-submit": "operational",
  "doc-materialize": "operational",
  "doc-retire": "operational",
  "doc-conflict-resolve": "operational",
  "doc-conflict-discard-local": "high_impact_governance",
  "doc-conflict-overwrite-center": "high_impact_governance",
  "fact-assign": "operational",
  "fact-unassign": "operational",
  "fact-record": "operational",
  "fact-reclassify": "operational",
  "fact-archive": "operational",
  "fact-unarchive": "operational",
  "fact-rematerialize": "operational",
  "fact-type-register": "high_impact_governance",
  "kb-put": "operational",
  "kb-mount": "high_impact_governance",
  "kb-publish": "high_impact_governance",
  // `ha kb import <file>` reads caller-local host files (`cli-local`) and spawns an external
  // ingest adapter in the CLI rather than on a daemon RPC route; brokered KB writes use `kb-put`.
  "kb-import": "host_admin_forbidden",
  "dossier-synthesize": "operational",
  // Decisions: proposing and routing is operational, rulings are governance.
  "decision-assign": "operational",
  "decision-unassign": "operational",
  "decision-rematerialize": "operational",
  "decision-repin": "operational",
  "decision-propose": "operational",
  "decision-dispatch-review": "operational",
  "decision-respond-review": "operational",
  "decision-claim-add": "operational",
  "decision-reckon": "operational",
  "decision-transition": "high_impact_governance",
  "decision-accept": "high_impact_governance",
  "decision-reject": "high_impact_governance",
  "decision-defer": "high_impact_governance",
  "decision-review": "high_impact_governance",
  "decision-override-review": "high_impact_governance",
  "decision-retire": "high_impact_governance",
  "decision-amend": "high_impact_governance",
  "decision-claim-fulfill": "high_impact_governance",
  "distill-candidate": "operational",
  "distill-promote": "high_impact_governance",
  "relation-relate": "operational",
  "relation-unrelate": "operational",
  "relation-reconfirm": "operational",
  // Repository configuration and preset surface.
  "settings-update": "high_impact_governance",
  "preset-install": "high_impact_governance",
  "preset-seed": "high_impact_governance",
  "preset-uninstall": "high_impact_governance",
  "preset-upgrade": "high_impact_governance",
  "preset-init": "high_impact_governance",
  "vertical-init": "high_impact_governance",
  "daemon-node-auto-claim": "high_impact_governance",
  "edge-auto-upgrade": "host_admin_forbidden",
  "script-run": "host_admin_forbidden",
  "preset-run-start": "host_admin_forbidden",
  // Host, identity, storage and fleet administration.
  "migrate-storage": "host_admin_forbidden",
  "assignment-migrate": "host_admin_forbidden",
  "vertical-declaration-migrate": "host_admin_forbidden",
  "edge-join": "host_admin_forbidden",
  "rbac-bootstrap": "host_admin_forbidden",
  "node-unregister": "host_admin_forbidden",
  "access-password-change": "host_admin_forbidden",
  "access-password-reset": "host_admin_forbidden",
  "permission-request-create": "host_admin_forbidden",
  "permission-request-decide": "host_admin_forbidden",
  "permission-request-withdraw": "host_admin_forbidden",
  "repo-bootstrap": "host_admin_forbidden",
  "people-delegate": "host_admin_forbidden",
  "people-revoke-delegation": "host_admin_forbidden",
  "ledger-backup": "host_admin_forbidden",
  "ledger-restore-drill": "host_admin_forbidden",
  "daemon-projection-rebuild": "host_admin_forbidden",
  "daemon-repo-register": "host_admin_forbidden",
  "daemon-repo-update": "host_admin_forbidden",
  "repo-unbind": "host_admin_forbidden",
  "repo-purge": "host_admin_forbidden",
  "daemon-connection-add": "host_admin_forbidden",
  "daemon-connection-update": "host_admin_forbidden",
  "daemon-connection-remove": "host_admin_forbidden",
  "daemon-connection-probe": "host_admin_forbidden",
  "daemon-service-install": "host_admin_forbidden",
  // Host OS service unit inspection runs in the CLI against launchd/systemd, not on a daemon RPC route; use daemon-status.
  "daemon-service-status": "host_admin_forbidden",
  "daemon-service-uninstall": "host_admin_forbidden",
  "daemon-start": "host_admin_forbidden",
  "daemon-stop": "host_admin_forbidden",
  "daemon-fleet-center-start": "host_admin_forbidden",
  "daemon-fleet-center-promote-from-edge": "host_admin_forbidden",
  "daemon-fleet-center-switch": "host_admin_forbidden",
  "daemon-fleet-edge-sync": "host_admin_forbidden",
  "daemon-fleet-edge-repoint": "host_admin_forbidden",
  "daemon-fleet-edge-prefetch": "host_admin_forbidden",
  "daemon-fleet-edge-backup-pull": "host_admin_forbidden",
  "daemon-fleet-edge-backup-restore": "host_admin_forbidden",
  "provider-create": "host_admin_forbidden",
  "provider-update": "host_admin_forbidden",
  "provider-delete": "host_admin_forbidden",
  "provider-probe": "host_admin_forbidden",
  "provider-list": "read_only",
  "provider-show": "read_only",
  // Explicit read-only commands across task, peer, CEO, agent, squad, doc, fact, decision,
  // runtime, schedule, dossier, settings, event, preset, vertical, template and script surfaces.
  "task-dispatches": "read_only",
  "task-review": "read_only",
  "work-list": "read_only",
  "work-show": "read_only",
  "work-receipt": "read_only",
  "work-watch": "read_only",
  "task-list": "read_only",
  "task-show": "read_only",
  "task-artifact-read": "read_only",
  "task-read-set": "read_only",
  "task-pr-status": "read_only",
  "task-delivery-certificate": "read_only",
  "receipt-show": "read_only",
  "relation-triples": "read_only",
  "relation-list": "read_only",
  graph: "read_only",
  trace: "read_only",
  agenda: "read_only",
  explain: "read_only",
  "doctor-health": "read_only",
  "todo-list": "read_only",
  "todo-show": "read_only",
  "peer-watch": "read_only",
  "peer-inbox": "read_only",
  "ceo-delegation-show": "read_only",
  "ceo-delegations": "read_only",
  "ceo-status": "read_only",
  "ceo-history": "read_only",
  "ceo-proposals": "read_only",
  "channel-list": "read_only",
  "vertical-kind-list": "read_only",
  "vertical-kind-show": "read_only",
  "squad-status": "read_only",
  "squad-list": "read_only",
  "squad-inspect": "read_only",
  "squad-validate": "read_only",
  "entity-get": "read_only",
  "entity-list": "read_only",
  "agent-list": "read_only",
  "agent-inspect": "read_only",
  "agent-validate": "read_only",
  "agent-history": "read_only",
  "agent-diff": "read_only",
  "agent-version-read": "read_only",
  "doc-status": "read_only",
  "doc-sync-dry-run": "read_only",
  "doc-show": "read_only",
  "fact-type-list": "read_only",
  "fact-show": "read_only",
  "kb-catalog": "read_only",
  "kb-search": "read_only",
  "kb-outline": "read_only",
  "kb-read": "read_only",
  "kb-trace": "read_only",
  "decision-validate": "read_only",
  "decision-verify": "read_only",
  "decision-list": "read_only",
  "decision-show": "read_only",
  "daemon-status": "read_only",
  "runtime-status": "read_only",
  "runtime-sessions-await": "read_only",
  "runtime-collect": "read_only",
  "schedule-list": "read_only",
  "schedule-reckon": "read_only",
  "schedule-runs": "read_only",
  "schedule-show": "read_only",
  "dossier-status": "read_only",
  "dossier-context": "read_only",
  "settings-read": "read_only",
  "settings-show": "read_only",
  "event-subscribe": "read_only",
  "event-list": "read_only",
  "event-show": "read_only",
  "human-attention": "read_only",
  "ledger-audit-export": "read_only",
  "preset-list": "read_only",
  "preset-inspect": "read_only",
  "preset-check": "read_only",
  "preset-validate": "read_only",
  "preset-audit": "read_only",
  "vertical-list": "read_only",
  "vertical-validate": "read_only",
  "vertical-simulate": "read_only",
  "template-list": "read_only",
  "template-render": "read_only",
  "script-list": "read_only",
  "script-inspect": "read_only",
});

/**
 * Argument guards a command needs on top of its own schema when an agent, not a human, issues it.
 * `allowedArgs` closes the field set, `deniedArgs` removes host-shaping fields, and `requiredArgs`
 * names fields that must be non-empty strings.
 */
const residentCeoArgumentGuards: Readonly<
  Record<
    string,
    {
      readonly allowedArgs?: readonly string[];
      readonly deniedArgs?: readonly string[];
      readonly requiredArgs?: readonly string[];
    }
  >
> = Object.freeze({
  // Only freeze recovery: installation paths, permissions and isolation stay human-owned.
  "runtime-instance-update": { allowedArgs: ["instanceId", "clearFreeze"], requiredArgs: ["instanceId"] },
  // A brokered dispatch must be bound to a task so it runs in that task's leased worktree.
  "agent-run": { requiredArgs: ["taskId", "agentId"], deniedArgs: ["cwd", "mcpPolicy", "permissionMode"] },
  "runtime-cancel": { requiredArgs: ["runtimeSessionId"] },
  "task-release": { requiredArgs: ["taskId"] },
  "task-start": { requiredArgs: ["taskId"] },
  "task-pr-status": { allowedArgs: ["taskId"], requiredArgs: ["taskId"] },
  "task-pr-rerun-failed": { allowedArgs: ["taskId"], requiredArgs: ["taskId"] },
  "task-pr-update-branch": { allowedArgs: ["taskId"], requiredArgs: ["taskId"] },
  "task-land": {
    allowedArgs: ["taskId", "executionId", "rationale"],
    requiredArgs: ["taskId"],
    deniedArgs: ["mergeMethod", "merge_method", "mergeStrategy", "merge_strategy", "squash", "rebase", "force"],
  },
});

type DaemonProtocolCommand = (typeof daemonProtocolCommands)[number];

export interface ResidentCeoHaCommandCatalogEntry {
  readonly command: string;
  readonly actionKind: string;
  readonly method: string;
  readonly commandClass: string;
  readonly internal: boolean;
  readonly riskTier: ResidentCeoHaCommandRiskTier | null;
  readonly allowedArgs: readonly string[] | null;
  readonly deniedArgs: readonly string[];
  readonly requiredArgs: readonly string[];
}

const commandsById: ReadonlyMap<string, DaemonProtocolCommand> = new Map(
  daemonProtocolCommands.map((entry) => [entry.id, entry] as const),
);

function riskTierFor(command: DaemonProtocolCommand): ResidentCeoHaCommandRiskTier | null {
  return declaredResidentCeoRiskTiers[command.id] ?? null;
}

function catalogEntryFor(command: DaemonProtocolCommand): ResidentCeoHaCommandCatalogEntry {
  const guard = residentCeoArgumentGuards[command.id];
  return {
    command: command.id,
    actionKind: "actionKind" in command && typeof command.actionKind === "string" ? command.actionKind : command.id,
    method: command.method,
    commandClass: command.commandClass,
    internal: "internal" in command && command.internal === true,
    riskTier: riskTierFor(command),
    allowedArgs: guard?.allowedArgs ?? null,
    deniedArgs: guard?.deniedArgs ?? [],
    requiredArgs: guard?.requiredArgs ?? [],
  };
}

/** Catalog entry of one registered command, or null when the id is not in the registry. */
export function residentCeoHaCommandCatalogEntry(
  commandId: string,
  registry: ReadonlyMap<string, DaemonProtocolCommand> = commandsById,
): ResidentCeoHaCommandCatalogEntry | null {
  const command = registry.get(commandId);
  return command ? catalogEntryFor(command) : null;
}

/** The full brokered catalog derived from the registry, in registry order. */
export function residentCeoHaCommandCatalog(): readonly ResidentCeoHaCommandCatalogEntry[] {
  return daemonProtocolCommands.map(catalogEntryFor);
}

/** Declared ids that no longer exist in the registry; the coverage test keeps this empty. */
export function staleResidentCeoRiskDeclarations(): readonly string[] {
  return [...Object.keys(declaredResidentCeoRiskTiers), ...Object.keys(residentCeoArgumentGuards)].filter(
    (id) => !commandsById.has(id),
  );
}
