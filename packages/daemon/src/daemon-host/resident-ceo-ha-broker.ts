import {
  aggregateResidentCeoLeaseOwnership,
  classifyResidentCeoLeaseOwnership,
  isResidentCeoSenderTrustLevel,
  type ResidentCeoTrustedSender,
  type ResidentCeoHaCommandOwnership,
  type ResidentCeoLeaseOwnership,
  type ResidentCeoLeaseSnapshot,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type {
  ResidentCeoHaCommandExecution,
  ResidentCeoHaCommandPort,
  ResidentCeoHaCommandPreparation,
} from "@harness-anything/application/internal/commands/resident-ceo.ts";
import type { DaemonHost } from "./daemon-host-types.ts";
import { actionForDaemonMethod, daemonMethodNameSets } from "./protocol/daemon-protocol-commands.ts";
import { isDaemonReadRoute } from "./protocol/daemon-protocol.contract.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { DaemonAgendaResult } from "./protocol/daemon-protocol-results.ts";
import {
  residentCeoHaCommandCatalog,
  residentCeoHaCommandCatalogEntry,
  type ResidentCeoHaCommandCatalogEntry,
} from "./protocol/daemon-protocol-commands-resident-ceo-risk.ts";
import { validateCatalogActionPayload } from "./protocol/daemon-protocol-validate-task.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

export interface ResidentCeoHaBrokerBridge {
  readonly host: Pick<
    DaemonHost,
    "run" | "read" | "spawnRuntime" | "cancelRuntime" | "residentCeo" | "runtimeInstance"
  > &
    Partial<
      Pick<DaemonHost, "steerRuntime" | "handoffRuntime" | "decisionProvider" | "status" | "configureNodeAutoClaim">
    >;
  readonly codedError: (code: string, message: string) => Error;
  readonly now?: () => string;
}

const directRepoActionMethods = new Set([
  "repo.task.run",
  "repo.task.read",
  "repo.trace.read",
  "repo.task.witness.run",
]);
const envelopeRepoActionMethods = new Set(["repo.task.run", "repo.task.read", "repo.trace.read"]);
const readOnlyRepoActionMethods = new Set(["repo.task.read", "repo.trace.read"]);
const residentCeoOperations = new Set([
  "start",
  "stop",
  "status",
  "history",
  "proposals",
  "delegation.read",
  "delegations.list",
]);
const RESIDENT_CEO_MAX_HA_DETAIL_CHARS = 1_500;

type ResidentCeoHaBrokerRoute =
  | "repo_action"
  | "repo_read"
  | "runtime_spawn"
  | "runtime_cancel"
  | "runtime_steer"
  | "runtime_handoff"
  | "runtime_instance"
  | "decision_provider"
  | "resident_ceo"
  | "daemon_status"
  | "node_auto_claim";

function resolveBrokerRoute(
  entry: ResidentCeoHaCommandCatalogEntry,
  host: ResidentCeoHaBrokerBridge["host"],
): ResidentCeoHaBrokerRoute | null {
  if (entry.internal || entry.riskTier === null || entry.riskTier === "host_admin_forbidden") return null;
  if (isDaemonReadRoute(entry.method) && !entry.method.startsWith("daemon.gui.")) return "repo_read";
  if (entry.method === "repo.agentRuntime.spawn") return "runtime_spawn";
  if (entry.method === "repo.agentRuntime.cancel") return "runtime_cancel";
  if (entry.method === "repo.agentRuntime.steer") return host.steerRuntime !== undefined ? "runtime_steer" : null;
  if (entry.method === "repo.agentRuntime.handoff") return host.handoffRuntime !== undefined ? "runtime_handoff" : null;
  if (entry.method.startsWith("daemon.runtimeInstance.")) return "runtime_instance";
  if (entry.method.startsWith("daemon.provider."))
    return host.decisionProvider !== undefined ? "decision_provider" : null;
  if (
    entry.method.startsWith("repo.residentCeo.") &&
    residentCeoOperations.has(entry.method.slice("repo.residentCeo.".length))
  )
    return "resident_ceo";
  if (entry.method === "daemon.status") return host.status !== undefined ? "daemon_status" : null;
  if (entry.method === "daemon.nodeAutoClaim.configure")
    return host.configureNodeAutoClaim !== undefined ? "node_auto_claim" : null;
  if (
    directRepoActionMethods.has(entry.method) ||
    (entry.method.startsWith("repo.") &&
      !entry.method.startsWith("repo.terminal.") &&
      !entry.method.startsWith("repo.gui.") &&
      (daemonMethodNameSets.preset.has(entry.method) || daemonMethodNameSets.guiAction.has(entry.method)))
  )
    return "repo_action";
  return null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Envelope checks plus the command's own declared action schema where the registry has one. */
function argumentErrors(entry: ResidentCeoHaCommandCatalogEntry, args: Readonly<Record<string, unknown>>): string[] {
  const errors: string[] = [];
  for (const field of entry.requiredArgs)
    if (!nonEmptyString(args[field])) errors.push(`${entry.command} requires a non-empty ${field}.`);
  if (entry.allowedArgs !== null)
    for (const field of Object.keys(args))
      if (!entry.allowedArgs.includes(field))
        errors.push(
          `${entry.command} accepts only ${entry.allowedArgs.join(", ")} from the Resident CEO; got ${field}.`,
        );
  for (const field of entry.deniedArgs)
    if (Object.hasOwn(args, field)) errors.push(`${entry.command} does not accept ${field} from the Resident CEO.`);
  if (entry.method === "repo.task.run" || entry.method === "repo.task.read")
    errors.push(
      ...validateCatalogActionPayload({ payload: { action: { ...args, kind: entry.actionKind } as JsonObject } }),
    );
  return errors;
}

function parseEvidence(evidence: unknown): Record<string, unknown> | null {
  if (typeof evidence !== "string" || evidence.trim().length === 0) return null;
  const parsed: unknown = JSON.parse(evidence);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

export function isResidentCeoAcceptedWriteOutcome(outcome: unknown): boolean {
  return outcome === "applied" || outcome === "no_changes" || outcome === "pending";
}

export function residentCeoReceiptFailureMessage(
  receipt: {
    readonly rejectionExplanation?: unknown;
    readonly nextAction?: unknown;
    readonly outcome?: unknown;
    readonly code?: unknown;
  },
  fallback: string,
): string {
  const explanation = typeof receipt.rejectionExplanation === "string" ? receipt.rejectionExplanation.trim() : "";
  if (explanation.length > 0) return explanation;
  const nextAction = typeof receipt.nextAction === "string" ? receipt.nextAction.trim() : "";
  if (nextAction.length > 0) return nextAction;
  const details: string[] = [];
  if (typeof receipt.outcome === "string" && receipt.outcome.trim().length > 0)
    details.push(`outcome=${receipt.outcome.trim()}`);
  if (typeof receipt.code === "string" && receipt.code.trim().length > 0) details.push(`code=${receipt.code.trim()}`);
  return details.length > 0 ? `${fallback} (${details.join(", ")})` : fallback;
}

function boundDetail(value: string, limit = RESIDENT_CEO_MAX_HA_DETAIL_CHARS): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function boundedAgendaDetail(command: string, agenda: DaemonAgendaResult): string {
  const { summary, surfaceOverlaps, surfaceOverlapsTruncated, ...agendaFields } = agenda;
  if (!surfaceOverlaps?.length && surfaceOverlapsTruncated !== true) {
    return boundDetail(`${command}: ${JSON.stringify(agenda)}`);
  }

  const attentionKeys = new Set(["awaitingYou", "awaitingRework", "awaitingAdjudication", "underReview"]);
  const attention = Object.fromEntries(Object.entries(agendaFields).filter(([key]) => attentionKeys.has(key)));
  const remainingFields = Object.fromEntries(Object.entries(agendaFields).filter(([key]) => !attentionKeys.has(key)));
  const agendaPrefix = [
    boundDetail(`${command}: ${summary ?? ""}`, 600),
    boundDetail(JSON.stringify(attention), 300),
    boundDetail(JSON.stringify(remainingFields), 50),
  ].join("\n");
  const overlapPrefix = "\n在制写面重叠：";
  const overlapRows = (surfaceOverlaps ?? []).map(
    (overlap) =>
      `${overlap.taskId} ↔ ${overlap.targetTaskId} · ${overlap.paths.join(", ")}（${overlap.confidence}） ${overlap.title} ↔ ${overlap.targetTitle}`,
  );
  const overlapLines: string[] = [];
  let overlapLength = overlapPrefix.length;
  for (const row of overlapRows) {
    const line = `\n${boundDetail(row, 180)}`;
    if (agendaPrefix.length + overlapLength + line.length > RESIDENT_CEO_MAX_HA_DETAIL_CHARS - 20) break;
    overlapLines.push(line);
    overlapLength += line.length;
  }
  const truncated = surfaceOverlapsTruncated === true || overlapLines.length < overlapRows.length;
  const truncationNote = truncated ? "\n…（重叠摘要已截断）" : "";
  return boundDetail(`${agendaPrefix}${overlapPrefix}${overlapLines.join("")}${truncationNote}`);
}

function targetRefOf(args: Readonly<Record<string, unknown>>): string | null {
  if (nonEmptyString(args.taskId)) return `task/${args.taskId}`;
  if (nonEmptyString(args.runtimeSessionId)) return `session/${args.runtimeSessionId}`;
  if (nonEmptyString(args.dispatchId)) return `dispatch/${args.dispatchId}`;
  if (nonEmptyString(args.instanceId)) return `runtime-instance/${args.instanceId}`;
  if (nonEmptyString(args.requestId)) return `peer/${args.requestId}`;
  if (nonEmptyString(args.decisionId)) return `decision/${args.decisionId}`;
  if (nonEmptyString(args.scheduleId)) return `schedule/${args.scheduleId}`;
  if (nonEmptyString(args.slotId)) return `dossier/${args.slotId}`;
  if (nonEmptyString(args.providerId)) return `provider/${args.providerId}`;
  return null;
}

function repoActionPayload(
  entry: ResidentCeoHaCommandCatalogEntry,
  args: JsonObject,
): Parameters<DaemonHost["run"]>[1] {
  if (envelopeRepoActionMethods.has(entry.method))
    return actionForDaemonMethod(entry.method, {
      action: { ...args, kind: entry.actionKind } as JsonObject,
    }) as Parameters<DaemonHost["run"]>[1];
  const payload: JsonObject =
    entry.command === "work-create" && args.taskClass === undefined ? { ...args, taskClass: "work" } : args;
  return actionForDaemonMethod(entry.method, payload) as Parameters<DaemonHost["run"]>[1];
}

/**
 * Brokered HA command port: catalog lookup, argument checks, target ownership and routed execution.
 * Every call runs through the daemon host with the principal's authentication context, so the
 * host's own RBAC and write-path validation stay the final authority.
 */
export function makeResidentCeoHaBroker(
  bridge: ResidentCeoHaBrokerBridge,
  repoId: string,
  auth: DaemonAuthenticationContext,
  catalogEntry: (command: string) => ResidentCeoHaCommandCatalogEntry | null = residentCeoHaCommandCatalogEntry,
): ResidentCeoHaCommandPort {
  const nowIso = (): string => bridge.now?.() ?? new Date().toISOString();

  const taskLeaseOwnership = async (
    taskId: string,
    principalPersonId: string,
  ): Promise<{ readonly ownership: ResidentCeoLeaseOwnership; readonly hadExecutions: boolean } | null> => {
    const shown = (await bridge.host.run(repoId, { kind: "task-show", taskId }, auth)) as unknown as Record<
      string,
      unknown
    >;
    if (shown.outcome !== "applied" && shown.outcome !== "no_changes") return null;
    const evidence = parseEvidence(shown.evidence);
    if (!evidence?.task || typeof evidence.task !== "object") return null;
    const lease =
      evidence.lease && typeof evidence.lease === "object" && !Array.isArray(evidence.lease)
        ? (evidence.lease as ResidentCeoLeaseSnapshot)
        : null;
    const hadExecutions = Array.isArray(evidence.executions) && evidence.executions.length > 0;
    return {
      ownership: classifyResidentCeoLeaseOwnership({ lease, principalPersonId, nowIso: nowIso() }),
      hadExecutions,
    };
  };

  const sessionLeaseOwnership = async (
    runtimeSessionId: string,
    principalPersonId: string,
  ): Promise<readonly ResidentCeoLeaseOwnership[] | null> => {
    const read = (await bridge.host.read(
      repoId,
      "repo.agentRuntime.sessions.read",
      { runtimeSessionId },
      auth,
    )) as unknown as { readonly session?: { readonly associations?: readonly unknown[] } };
    const associations = Array.isArray(read.session?.associations) ? read.session.associations : [];
    if (associations.length === 0) return null;
    return associations.map((raw) => {
      const association = raw as {
        readonly holder?: { readonly personId?: unknown } | null;
        readonly lease?: { readonly phase?: unknown; readonly expiresAt?: unknown } | null;
      };
      const holderPersonId = typeof association.holder?.personId === "string" ? association.holder.personId : null;
      if (association.lease === null || association.lease === undefined) {
        if (holderPersonId !== null && holderPersonId !== principalPersonId) return "foreign_expired";
        return "none";
      }
      const lease: ResidentCeoLeaseSnapshot = {
        phase: association.lease.phase,
        expiresAt: association.lease.expiresAt,
        actor: { principal: { personId: holderPersonId } },
      };
      return classifyResidentCeoLeaseOwnership({ lease, principalPersonId, nowIso: nowIso() });
    });
  };

  const resolveOwnership = async (
    entry: ResidentCeoHaCommandCatalogEntry,
    args: Readonly<Record<string, unknown>>,
    principalPersonId: string,
  ): Promise<ResidentCeoHaCommandOwnership> => {
    const leases: ResidentCeoLeaseOwnership[] = [];
    const runtimeTargeted = entry.method.startsWith("repo.agentRuntime.") && entry.method !== "repo.agentRuntime.spawn";
    if (runtimeTargeted && nonEmptyString(args.runtimeSessionId)) {
      const sessionLeases = await sessionLeaseOwnership(args.runtimeSessionId, principalPersonId);
      if (sessionLeases === null) return "unresolved";
      leases.push(...sessionLeases);
    } else if (runtimeTargeted && !nonEmptyString(args.taskId)) {
      return "unresolved";
    }
    if (nonEmptyString(args.taskId)) {
      const taskLease = await taskLeaseOwnership(args.taskId, principalPersonId);
      if (taskLease === null) return "unresolved";
      leases.push(taskLease.ownership);
    }
    return aggregateResidentCeoLeaseOwnership(leases);
  };

  const prepare: ResidentCeoHaCommandPort["prepare"] = async (input) => {
    const entry = catalogEntry(input.command);
    if (entry === null)
      return {
        known: false,
        internal: false,
        routable: false,
        riskTier: null,
        argErrors: [],
        ownership: "none",
        targetRef: null,
      } satisfies ResidentCeoHaCommandPreparation;
    const base = {
      known: true,
      internal: entry.internal,
      routable: resolveBrokerRoute(entry, bridge.host) !== null,
      riskTier: entry.riskTier,
      targetRef: targetRefOf(input.args),
    };
    if (entry.internal || entry.riskTier === null || entry.riskTier === "host_admin_forbidden")
      return { ...base, argErrors: [], ownership: "none" };
    const argErrors = argumentErrors(entry, input.args);
    if (argErrors.length > 0 || entry.riskTier === "read_only" || !base.routable)
      return { ...base, argErrors, ownership: "none" };
    return { ...base, argErrors, ownership: await resolveOwnership(entry, input.args, input.principalPersonId) };
  };

  const execute: ResidentCeoHaCommandPort["execute"] = async (input): Promise<ResidentCeoHaCommandExecution> => {
    const entry = catalogEntry(input.command);
    const route = entry === null ? null : resolveBrokerRoute(entry, bridge.host);
    if (entry === null || route === null)
      throw bridge.codedError(
        "resident_ceo_ha_command_unroutable",
        `${input.command} has no Resident CEO broker route.`,
      );
    const argErrors = argumentErrors(entry, input.args);
    if (argErrors.length > 0) throw bridge.codedError("resident_ceo_ha_command_invalid_args", argErrors.join(" "));
    const args = input.args as JsonObject;
    const targetRef = targetRefOf(input.args);
    switch (route) {
      case "repo_action": {
        const receipt = (await bridge.host.run(repoId, repoActionPayload(entry, args), auth)) as unknown as Record<
          string,
          unknown
        >;
        const accepted = readOnlyRepoActionMethods.has(entry.method)
          ? receipt.outcome === "applied" || receipt.outcome === "no_changes"
          : isResidentCeoAcceptedWriteOutcome(receipt.outcome);
        if (!accepted) {
          // A preceding `runtime-cancel` settles an implementer runtime and releases its task lease
          // atomically; a follow-up `task-release` for that same task then sees `lease_not_found`.
          // Report truthful `no_changes` when `task-show` confirms the task had executions and now
          // holds no active lease; never-started tasks still surface `lease_not_found`.
          if (entry.command === "task-release" && receipt.code === "lease_not_found" && nonEmptyString(args.taskId)) {
            const inspected = await taskLeaseOwnership(args.taskId, "");
            if (inspected !== null && inspected.hadExecutions && inspected.ownership === "none") {
              return {
                resultRef: targetRef,
                taskId: args.taskId,
                detail: `task-release no_changes on ${targetRef ?? `task/${args.taskId}`}: lease already released.`,
              };
            }
          }
          throw bridge.codedError(
            typeof receipt.code === "string" ? receipt.code : "resident_ceo_ha_command_failed",
            residentCeoReceiptFailureMessage(receipt, `${input.command} was rejected.`),
          );
        }
        const evidence = typeof receipt.evidence === "string" ? receipt.evidence : "";
        const directTaskId =
          entry.method === "repo.task.create" && typeof receipt.taskId === "string" && receipt.taskId.trim().length > 0
            ? receipt.taskId.trim()
            : null;
        const parsed = entry.method === "repo.task.create" && directTaskId === null ? parseEvidence(evidence) : null;
        const createdTask =
          directTaskId ??
          (parsed?.task &&
          typeof parsed.task === "object" &&
          typeof (parsed.task as { taskId?: unknown }).taskId === "string"
            ? (parsed.task as { taskId: string }).taskId
            : typeof parsed?.taskId === "string"
              ? parsed.taskId
              : null);
        const summary = typeof receipt.summary === "string" ? receipt.summary.trim() : "";
        return {
          resultRef: createdTask ? `task/${createdTask}` : targetRef,
          taskId: createdTask ?? (nonEmptyString(args.taskId) ? args.taskId : null),
          detail: boundDetail(
            summary.length > 0
              ? `${input.command} ${String(receipt.outcome)}: ${summary}`
              : entry.method === "repo.task.read" && evidence.length > 0
                ? `${input.command} ${String(receipt.outcome)}: ${evidence}`
                : `${input.command} ${String(receipt.outcome)}${targetRef ? ` on ${targetRef}` : ""}.`,
          ),
        };
      }
      case "repo_read": {
        const read = await bridge.host.read(repoId, entry.method as Parameters<DaemonHost["read"]>[1], args, auth);
        const agenda = entry.method === "repo.agenda.read" ? (read as DaemonAgendaResult) : null;
        return {
          resultRef: targetRef,
          detail: agenda
            ? boundedAgendaDetail(input.command, agenda)
            : boundDetail(`${input.command}: ${JSON.stringify(read)}`),
        };
      }
      case "runtime_spawn": {
        const spawned = await bridge.host.spawnRuntime(
          repoId,
          // Scope a new runtime to this wake or approval. Reusing a caller's key could adopt a sibling.
          { ...args, dispatchKey: input.idempotencyKey },
          auth,
        );
        const runtimeSessionId = typeof spawned.runtimeSessionId === "string" ? spawned.runtimeSessionId : null;
        return {
          spawned: true,
          resultRef: runtimeSessionId ? `session/${runtimeSessionId}` : targetRef,
          runtimeSessionId,
          taskId: nonEmptyString(args.taskId) ? args.taskId : null,
          detail: `${input.command} dispatched${runtimeSessionId ? ` runtime ${runtimeSessionId}` : ""}${targetRef ? ` for ${targetRef}` : ""}.`,
        };
      }
      case "runtime_cancel": {
        const cancelled = await bridge.host.cancelRuntime(repoId, args, auth);
        return {
          resultRef: targetRef,
          runtimeSessionId: nonEmptyString(args.runtimeSessionId) ? args.runtimeSessionId : null,
          detail: boundDetail(`${input.command} on ${targetRef ?? "runtime"}: ${JSON.stringify(cancelled)}`),
        };
      }
      case "runtime_steer": {
        const steered = await bridge.host.steerRuntime!(
          repoId,
          { idempotencyKey: input.idempotencyKey, ...args },
          auth,
        );
        return { resultRef: targetRef, detail: boundDetail(`${input.command}: ${JSON.stringify(steered)}`) };
      }
      case "runtime_handoff": {
        const operation = entry.command.startsWith("runtime-handoff-")
          ? entry.command.slice("runtime-handoff-".length)
          : undefined;
        const handed = await bridge.host.handoffRuntime!(
          repoId,
          { ...(operation && !nonEmptyString(args.operation) ? { operation } : {}), ...args },
          auth,
        );
        return { resultRef: targetRef, detail: boundDetail(`${input.command}: ${JSON.stringify(handed)}`) };
      }
      case "runtime_instance": {
        const result = await bridge.host.runtimeInstance(entry.method, args, auth, repoId);
        return {
          resultRef: targetRef,
          detail: boundDetail(
            `${input.command}${targetRef ? ` ${targetRef}` : ""}: ${typeof result.summary === "string" ? result.summary : "ok"}${result.providerHealthCleared === true ? " (provider health cleared)" : ""}`,
          ),
        };
      }
      case "decision_provider": {
        const result = await bridge.host.decisionProvider!(entry.method, args, auth);
        return { resultRef: targetRef, detail: boundDetail(`${input.command}: ${JSON.stringify(result)}`) };
      }
      case "resident_ceo": {
        const operation = entry.method.slice("repo.residentCeo.".length) as Parameters<DaemonHost["residentCeo"]>[1];
        const result = await bridge.host.residentCeo(repoId, operation, args, auth);
        return {
          resultRef: targetRef,
          detail: boundDetail(`${input.command}: ${typeof result.summary === "string" ? result.summary : "ok"}`),
        };
      }
      case "daemon_status": {
        const status = bridge.host.status!();
        return { resultRef: targetRef, detail: boundDetail(`${input.command}: ${status.summary}`) };
      }
      case "node_auto_claim": {
        const policy = Object.hasOwn(args, "policy") ? args.policy : args;
        const result = await bridge.host.configureNodeAutoClaim!(policy, auth);
        return { resultRef: targetRef, detail: boundDetail(`${input.command}: ${JSON.stringify(result)}`) };
      }
    }
  };

  return { prepare, execute };
}

let cachedProtocolLines: readonly string[] | null = null;

/**
 * Prompt lines advertising the brokered HA command protocol. The command lists are derived from the
 * same catalog the broker enforces, so the advertised surface cannot drift from the executed one.
 */
export function residentCeoHaCommandProtocolLines(): readonly string[] {
  if (cachedProtocolLines !== null) return cachedProtocolLines;
  const brokerable = residentCeoHaCommandCatalog().filter((entry) => !entry.internal);
  const idsFor = (tier: string): string =>
    brokerable
      .filter((entry) => entry.riskTier === tier)
      .map((entry) => entry.command)
      .join(", ");
  cachedProtocolLines = Object.freeze([
    'Brokered HA command (any registered `ha` command, wire field names as args): {"action":"ha_command","command":"<command-id>","args":{...},"rationale":"..."} (max 6/turn). Examples: {"action":"ha_command","command":"runtime-cancel","args":{"runtimeSessionId":"..."}} | {"action":"ha_command","command":"task-release","args":{"taskId":"...","reason":"..."}} | {"action":"ha_command","command":"runtime-instance-update","args":{"instanceId":"...","clearFreeze":true}} | {"action":"ha_command","command":"task-start","args":{"taskId":"..."}} then {"action":"ha_command","command":"agent-run","args":{"taskId":"...","agentId":"...","prompt":"..."}}.',
    `Read-only commands (run for owner and delegation-only+ senders; PR inspection via task-pr-status): ${idsFor("read_only")}.`,
    `Operational commands (run for the owner and ha-operational/ha-full-trusted senders): ${idsFor("operational")}.`,
    `Governance commands (ha-full-trusted only, otherwise queued for owner approval): ${idsFor("high_impact_governance")}.`,
    "Host-admin commands (daemon/service/fleet/credentials/RBAC/storage, raw runtime-run, script-run) are always refused. Leases held by another principal are never overridden.",
  ]);
  return cachedProtocolLines;
}

/**
 * Parses `ceo config` trusted senders: CLI rows `<person-id>=<level>` or `{personId, trust}` objects.
 * Absent stays absent so `configure` keeps the previous policy; kernel normalization owns id rules.
 */
export function parseResidentCeoTrustedSendersPayload(
  value: unknown,
  codedError: (code: string, message: string) => Error,
): readonly ResidentCeoTrustedSender[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw codedError("invalid_field", "trustedSenders must be an array.");
  return value.map((entry): ResidentCeoTrustedSender => {
    const [personId, trust] =
      typeof entry === "string"
        ? [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]
        : entry !== null && typeof entry === "object"
          ? [(entry as { personId?: unknown }).personId, (entry as { trust?: unknown }).trust]
          : [undefined, undefined];
    if (typeof personId !== "string" || personId.length === 0 || !isResidentCeoSenderTrustLevel(trust))
      throw codedError(
        "invalid_field",
        "trustedSenders entries must be <person-id>=<delegation-only|ha-operational|ha-full-trusted>.",
      );
    return { personId, trust };
  });
}
