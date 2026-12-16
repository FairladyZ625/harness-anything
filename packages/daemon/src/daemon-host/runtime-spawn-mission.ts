import {
  runtimeInstanceDispatchModels,
  runtimeInstanceModelCatalogWarning,
} from "@harness-anything/kernel/internal/domain/runtime-instance-contract.ts";
import type {
  RuntimeInstanceDispatchState,
  RuntimeSelectionStrategy,
} from "@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts";
import { existsSync } from "node:fs";
import path from "node:path";
import type { AgentRole, TaskLifecycleSnapshot, TaskProjection } from "@harness-anything/kernel";
import {
  consumeKnownError,
  documentWorkspacePath,
  findExhaustedSubscriptionQuotaWindow,
  projectRuntimeProviderHealth,
  resolveHarnessLayout,
} from "@harness-anything/kernel";
import { projectedRepositorySettings } from "./repo-cell-settings-state.ts";
import { agentRolePrompt } from "./agent-role-prompts.ts";
import type { HostingProviderKind } from "./hosting-provider.ts";
import { runtimeExecutionRoleForLaunch } from "./runtime-execution-scope.ts";
import {
  agentRuntimeModelMatches,
  agentRuntimeTargetForKind,
  agentRuntimeTargetSummary,
  agentRuntimeKindMatches,
} from "./agent-runtime-contract.ts";
import { compareRuntimeInstanceRank, runtimeInstanceRank } from "./runtime-instance-selection.ts";
import type { RuntimeInstanceSummary } from "./agent-runtime-instances.ts";
import {
  effectiveProviderBlockedUntil,
  type RuntimeProviderHealth,
} from "../runtime-engine/runtime-provider-health.ts";
import { type ResolvedAgentSkill } from "./agent-skills.ts";
import { resolveContainedPath } from "./contained-path.ts";
import type { GitHistoryPort } from "@harness-anything/application/internal/queries/file-trace-read.ts";
import { assembleTaskCausalContext, reserveCausalContextBytes } from "./dispatch-causal-context.ts";
import { requiredRuntimeSpawnText, runtimeSpawnError } from "../runtime-engine/runtime-spawn-errors.ts";
import type {
  RemoteRuntimePersistence,
  RuntimeAgent,
  RuntimeDaemonRoute,
  RuntimeSessionSelection,
} from "./runtime-spawn-types.ts";
import { assertTaskTransitionDocumentReady } from "./transition-document-access.ts";
import { workerLedgerPath } from "./worktree-setup.ts";
import { presetSnapshotReader, taskOutputShape } from "./task-worktree.ts";
import {
  runtimeProgressSnapshot,
  type RuntimeWorkspaceProgress,
  latestRuntimeContinuationSeed,
} from "./runtime-continuation-context.ts";
import {
  readTaskEscalations,
  renderTaskEscalations,
} from "@harness-anything/application/internal/queries/task-escalation-context.ts";
import { claudeWorkspaceWriteCli, runtimeVendorForKind } from "../runtime-engine/runtime-inventory.ts";

export function resolveRuntimeCwd(root: string, value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw runtimeSpawnError("invalid_runtime_cwd", "cwd requires a closed scope object.");
  const cwd = value as Record<string, unknown>,
    allowed = cwd.scope === "repo-root" ? ["scope"] : ["scope", "path"];
  if (
    Object.keys(cwd).some((key) => !allowed.includes(key)) ||
    !["repo-root", "repo-relative"].includes(String(cwd.scope))
  )
    throw runtimeSpawnError("invalid_runtime_cwd", "Runtime cwd scope is invalid.");
  const requestedPath = cwd.scope === "repo-root" ? "." : requiredRuntimeSpawnText(cwd.path, "cwd.path"),
    candidate = path.resolve(root, requestedPath);
  if (!existsSync(candidate)) throw runtimeSpawnError("invalid_runtime_cwd", "Runtime cwd directory does not exist.");
  const resolved = resolveContainedPath(root, requestedPath);
  if (resolved === null) throw runtimeSpawnError("invalid_runtime_cwd", "Runtime cwd must stay inside the repository.");
  return resolved;
}

export function decisionReviewTarget(value: unknown): {
  readonly kind: "decision";
  readonly decisionId: string;
  readonly digest: string;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const target = value as Record<string, unknown>;
  if (target.kind !== "decision") return null;
  return {
    kind: "decision",
    decisionId: requiredRuntimeSpawnText(target.decisionId, "reviewTarget.decisionId"),
    digest: requiredRuntimeSpawnText(target.digest, "reviewTarget.digest"),
  };
}

export type ResolvedRuntimeDispatchRole = {
  readonly dispatchRole: string | undefined;
  readonly promptRole: AgentRole;
  readonly taskExecutionRole: "reviewer" | "coordinator" | "implementation";
  readonly roleMismatchNotice: string | undefined;
};

/**
 * Resolves the effective dispatch role once from the current launch request so prompt
 * assembly, execution scope, and settlement read from a single role source.
 */
export function resolveRuntimeDispatchRole(input: {
  readonly agentRole?: AgentRole | null;
  readonly requestedRole: string | undefined;
  readonly taskId: string | null;
  readonly readOnlyAttach: boolean;
  readonly trustedSchedule: boolean;
  readonly reviewerBinding: boolean;
  readonly decisionReviewTarget: boolean;
  readonly readOnlyCeiling: boolean;
}): ResolvedRuntimeDispatchRole {
  const tasklessExecutionRole =
    !input.taskId && !input.trustedSchedule && !input.reviewerBinding && !input.decisionReviewTarget
      ? runtimeExecutionRoleForLaunch({
          taskId: null,
          role: input.requestedRole === "reviewer" ? "reviewer" : "session",
          readOnlyCeiling: input.readOnlyCeiling,
        })
      : null;
  const isCoordinatorDefault =
    !input.reviewerBinding && input.agentRole === "commander" && input.requestedRole === undefined;
  let dispatchRole = input.requestedRole;
  if (tasklessExecutionRole === "read-only") {
    dispatchRole = "read-only";
  } else if (input.taskId !== null && !input.readOnlyAttach && isCoordinatorDefault) {
    dispatchRole = "coordinator";
  }
  const isCoordinatorDispatch =
    dispatchRole === "coordinator" ||
    (input.taskId === null && !input.decisionReviewTarget && dispatchRole !== "read-only" && isCoordinatorDefault);
  let promptRole: AgentRole = "worker";
  if (input.reviewerBinding || dispatchRole === "reviewer") {
    promptRole = "reviewer";
  } else if (isCoordinatorDispatch) {
    promptRole = "commander";
  }
  const taskExecutionRole: "reviewer" | "coordinator" | "implementation" =
    promptRole === "reviewer" ? "reviewer" : promptRole === "commander" ? "coordinator" : "implementation";
  const declaredRole = input.agentRole ?? null;
  const dispatchRoleLabel = dispatchRole ?? (promptRole === "commander" ? "coordinator" : promptRole);
  let roleMismatchNotice: string | undefined;
  if (declaredRole !== null && declaredRole !== promptRole) {
    roleMismatchNotice =
      `Agent declaration role "${declaredRole}" differs from dispatch role "${dispatchRoleLabel}"; ` +
      `using "${dispatchRoleLabel}" discipline.`;
  }
  return { dispatchRole, promptRole, taskExecutionRole, roleMismatchNotice };
}

export function assembleAgentPrompt(
  agent: RuntimeAgent,
  mission: string,
  preset?: string,
  skills: readonly ResolvedAgentSkill[] = [],
  privateReads: string | null = null,
  outputShape?: string | null,
  dispatchRole: AgentRole | undefined = agent.role,
  hostingProvider: HostingProviderKind | null = null,
): string {
  return [
    `# Agent Identity: ${agent.name} (${agent.id})`,
    agent.instructions.trim(),
    agentRolePrompt(dispatchRole, agent.hostAccess, outputShape, hostingProvider),
    ...(agent.prompts ?? []).map((prompt) => prompt.trim()).filter(Boolean),
    ...(preset?.trim() ? [preset.trim()] : []),
    ...(skills.length
      ? [
          "# Required Skills",
          "Read and follow every selected skill before doing the mission:",
          ...skills.map((skill) => `- ${skill.id}: ${skill.skillFile}`),
        ]
      : []),
    ...(privateReads === null ? [] : [privateReads]),
    "# Mission",
    mission,
  ].join("\n\n");
}

/**
 * Without an agent declaration, task dispatches default to worker discipline; review dispatches
 * explicitly select reviewer discipline. Direct prompts with neither task nor role pass through verbatim.
 * `privateReads` answers the private ledger paths the mission names, exactly as for a declared agent.
 */
export function assembleUnboundPrompt(
  mission: string,
  role?: AgentRole,
  privateReads: string | null = null,
  outputShape?: string | null,
  hostingProvider: HostingProviderKind | null = null,
): string {
  return [
    agentRolePrompt(role, undefined, outputShape, hostingProvider),
    ...(privateReads === null ? [] : [privateReads]),
    "# Mission",
    mission,
  ].join("\n\n");
}

export function dispatchMissionForPermission(
  mission: string,
  permissionMode: string | undefined,
  runtime?: {
    readonly kindId: string;
    readonly platform: NodeJS.Platform;
    readonly reviewer: boolean;
    readonly taskBound?: boolean;
  },
): string {
  if (permissionMode === "workspace-write" && runtime?.kindId === "claude" && runtime.taskBound)
    return [
      mission,
      "",
      "# Workspace-write CLI access",
      `Approved CLI entries: ${claudeWorkspaceWriteCli.prefixes.map((prefix) => `\`${prefix}\``).join(", ")}.`,
      `Approved subcommands: ${claudeWorkspaceWriteCli.commands.map((command) => `\`${command}\``).join(", ")}.`,
      "Use the daemon-installed `ha` on PATH; never use a repository-local node or npx entry for daemon access.",
      "The native Bash sandbox automatically approves commands within its filesystem and network boundary, including tests and git commits.",
      "The approved ha subcommands run outside that sandbox to reach the daemon; the daemon enforces this dispatch's task write scope.",
      "Read canonical ledger documents outside the working directory with `ha doc show --path <ledger path> --raw`.",
      "Run ha calls, tests, git add, and git commit as separate Bash calls; compound commands can require approval.",
    ].join("\n");
  if (permissionMode !== "read-only") return mission;
  return [
    mission,
    "",
    "# Read-only Dispatch Contract",
    "",
    ...(runtime?.reviewer && runtime.taskBound
      ? ["Repository writes are unavailable in this runtime. Read required ledger documents with `ha doc show`."]
      : ["Repository writes and daemon-ledger commands are unavailable in this runtime."]),
    "Do not call `ha task progress append`, `ha fact record`, or `ha doc sync --submit`;",
    "return the complete report in final stdout for the dispatcher to persist.",
    ...(runtime?.kindId === "codex" && runtime.platform === "win32" && runtime.reviewer
      ? [
          "For every local command, set the Codex `exec_command` tool's `shell` field to `cmd.exe` and use cmd syntax (for example `type`, `dir`, and `findstr`). The Windows read-only sandbox cannot launch its default PowerShell process.",
        ]
      : []),
  ].join("\n");
}

export function resolveRuntimeInstanceCandidates(input: {
  readonly requested?: string;
  /** The operator explicitly pinned the instance; the pin's model mismatch is the actionable error. */
  readonly explicitlyRequested?: boolean;
  readonly providerSessionId?: string;
  /** Soft affinity for same-task re-review continuation when no explicit override is given. */
  readonly preferredInstanceId?: string;
  /** Implementation vendor family to deprioritize within the same tier on first review. */
  readonly avoidVendor?: string;
  readonly unavailableReasons?: string[];
  readonly agent: RuntimeAgent | null;
  readonly model?: string;
  /** The concrete kind selected for an unbound runtime dispatch. */
  readonly runtimeKind?: string;
  /** This node's eligible catalog order for this repository, if explicitly configured. */
  readonly allowedInstanceIds?: readonly string[];
  readonly instances: readonly RuntimeInstanceSummary[];
  readonly sessions: readonly RuntimeSessionSelection[];
  readonly selectionStrategy?: RuntimeSelectionStrategy;
  readonly dispatchState?: RuntimeInstanceDispatchState;
  readonly health?: readonly RuntimeProviderHealth[];
  /** When true (fallback chain construction), retain candidates whose quota is currently exhausted so they can recover before later hops. */
  readonly chainMembershipOnly?: boolean;
  readonly now?: string;
}): string[] {
  const configured = input.allowedInstanceIds !== undefined,
    allowed = input.allowedInstanceIds ?? input.instances.map((instance) => instance.instanceId),
    allowedNames = allowed.length ? allowed.join(", ") : "none",
    enableCommand = (instanceId: string): string =>
      [...allowed, instanceId]
        .filter((value, index, values) => values.indexOf(value) === index)
        .map((value) => `--runtime-allowed-instance ${value}`)
        .join(" ");
  const assertAllowed = (instanceId: string): void => {
    if (configured && allowed.includes(instanceId)) return;
    if (!input.instances.some((instance) => instance.instanceId === instanceId))
      throw runtimeSpawnError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
    if (allowed.includes(instanceId)) return;
    throw runtimeSpawnError(
      "runtime_instance_not_allowed",
      `Runtime instance ${instanceId} is not allowed for this repository on this node. ` +
        `Allowed instances: ${allowedNames}. Adjust the local order with ` +
        `ha settings update ${enableCommand(instanceId)}.`,
    );
  };
  // An explicit instance pin and a resumed provider session both bypass the declaration filter
  // below, so they owe the same rule here: an Agent that declares runtimes never selects an
  // instance of another kind, whatever lane carried the choice in.
  const assertDeclarationServes = (instanceId: string): void => {
    if (input.agent === null) return;
    const instance = input.instances.find((row) => row.instanceId === instanceId);
    if (instance === undefined || agentRuntimeKindMatches(input.agent.runtimes, instance.kindId)) return;
    throw runtimeSpawnError(
      "agent_runtime_unavailable",
      `Agent ${input.agent.id} declares ${agentRuntimeTargetSummary(input.agent.runtimes)}, but ${instanceId} ` +
        `is a ${instance.kindId} instance. Dispatch it without the instance pin, resume a session served by a ` +
        `declared runtime, or add the runtime kind to the Agent declaration.`,
    );
  };
  if (input.providerSessionId) {
    const session = input.sessions.find((row) => row.providerSessionId === input.providerSessionId);
    if (session) {
      assertAllowed(session.instanceId);
      assertDeclarationServes(session.instanceId);
      return [session.instanceId];
    }
  }
  // A declaration's `instance` pin names the instance the dispatch wants, but it is not a launchable
  // route on its own: when that instance is disabled or no longer declares the model the dispatch
  // will ask for, the resolver must report the declaration-level cause (missing kind/model) instead
  // of letting the instance store throw its lower-level disabled/model error. An explicit request
  // from the operator keeps the hard pin and its precise error.
  let unusableDeclaredPin: string | undefined;
  if (input.requested) {
    assertAllowed(input.requested);
    assertDeclarationServes(input.requested);
    const pinned = input.instances.find((row) => row.instanceId === input.requested),
      pinnedModel =
        input.model ??
        (pinned === undefined
          ? undefined
          : agentRuntimeTargetForKind(input.agent?.runtimes ?? [], pinned.kindId)?.model),
      supported = pinned ? runtimeInstanceDispatchModels(pinned) : [],
      served = pinned?.enabled === true && agentRuntimeModelMatches(supported, pinnedModel ?? pinned.defaultModel);
    if (
      pinned?.enabled === true &&
      !served &&
      (input.explicitlyRequested === true || input.agent?.instance !== input.requested)
    )
      throw runtimeSpawnError(
        "invalid_runtime_model",
        `Model ${pinnedModel ?? pinned.defaultModel} is not available on runtime instance ${input.requested}. ` +
          `Supported models: ${supported.join(", ")}. ` +
          "Use --model <supported-model> or run ha runtime instance list, then retry with --instance <instance-id>." +
          ` ${runtimeInstanceModelCatalogWarning(pinned)}`.trimEnd(),
      );
    if (input.explicitlyRequested || input.agent?.instance !== input.requested || served) return [input.requested];
    unusableDeclaredPin = input.requested;
  }
  // input.model is the dispatch-level override (--model); the per-kind declared model lives
  // on the matching runtimes row and applies only when no override was given.
  const declaredModel = input.model,
    declaredType = input.runtimeKind,
    declaredTargets = input.agent?.runtimes;
  const unavailable = input.unavailableReasons ?? [],
    allowedInstances = input.instances.filter((instance) => allowed.includes(instance.instanceId)),
    // An unusable declaration pin is not a machine instance the declaration can use; excluding it
    // from the candidate set makes the report below name the missing runtime kind or model instead
    // of repeating that stale instance's disabled/model state. The allowlist emptiness check below
    // still reads `allowedInstances`, so a repository whose only allowed instance is that pin reports
    // the declaration-level cause rather than a false "no instance is allowed".
    instances = allowedInstances.filter((instance) => instance.instanceId !== unusableDeclaredPin);
  for (const instance of input.instances)
    if (!allowed.includes(instance.instanceId))
      unavailable.push(
        `${instance.kindId}/${instance.instanceId}: runtime_instance_not_allowed (enable with ha settings update ${enableCommand(instance.instanceId)})`,
      );
  for (const target of declaredTargets ?? (declaredType ? [{ type: declaredType }] : []))
    if (!instances.some((instance) => instance.kindId === target.type))
      unavailable.push(`${target.type}: runtime_instance_not_found (no local instance)`);
  for (const instance of instances) {
    if (
      (declaredType !== undefined && declaredType !== instance.kindId) ||
      (declaredTargets !== undefined && !agentRuntimeKindMatches(declaredTargets, instance.kindId))
    )
      continue;
    const explicitModel = declaredModel ?? declaredTargets?.find((row) => row.type === instance.kindId)?.model;
    const effectiveModel =
      explicitModel ??
      (typeof instance.defaultModel === "string" && instance.defaultModel.trim().length > 0
        ? instance.defaultModel
        : undefined);
    const now = input.now ?? new Date().toISOString();
    const providerHealth = input.health?.find((row) => row.instanceId === instance.instanceId),
      projectedHealth = projectRuntimeProviderHealth(providerHealth, now),
      healthUntil = projectedHealth.status === "frozen" ? null : projectedHealth.recoverAt,
      healthBlocked = projectedHealth.status !== "ready",
      modelQuotaBlocked =
        !input.chainMembershipOnly && !healthBlocked && instance.quota && effectiveModel
          ? findExhaustedSubscriptionQuotaWindow(instance.quota, now, { models: [effectiveModel] })
          : null,
      reason = !instance.enabled
        ? "runtime_instance_disabled"
        : healthBlocked
          ? `runtime_provider_unavailable (${projectedHealth.reason ?? "cooldown"}; recover at ${healthUntil})`
          : modelQuotaBlocked
            ? `runtime_provider_unavailable (quota_exhausted:${modelQuotaBlocked.window.id}; recover at ${modelQuotaBlocked.resetAt})`
            : !agentRuntimeModelMatches(runtimeInstanceDispatchModels(instance), explicitModel ?? instance.defaultModel)
              ? `agent_model_unavailable (${explicitModel})`
              : instance.authReadiness.status !== "ready" && instance.authReadiness.code !== "runtime_auth_not_checked"
                ? `${instance.authReadiness.code}: ${instance.authReadiness.hint}`
                : undefined;
    if (reason)
      unavailable.push(
        `${instance.kindId}/${instance.instanceId}: ${reason} ${runtimeInstanceModelCatalogWarning(instance)}`.trimEnd(),
      );
  }
  const detail = unavailable.length ? ` Candidates: ${unavailable.join("; ")}` : "";
  const typed = instances.filter(
    (instance) =>
      instance.enabled &&
      (declaredType === undefined || declaredType === instance.kindId) &&
      (declaredTargets === undefined || agentRuntimeKindMatches(declaredTargets, instance.kindId)),
  );
  // One resolver admits exact or case-insensitive models and ranks exact spellings first.
  const declared = declaredModel
    ? typed.filter((instance) => agentRuntimeModelMatches(runtimeInstanceDispatchModels(instance), declaredModel))
    : typed.filter((instance) => {
        const target = declaredTargets?.find((row) => row.type === instance.kindId);
        return agentRuntimeModelMatches(
          runtimeInstanceDispatchModels(instance),
          target?.model ?? instance.defaultModel,
        );
      });
  const targetSummary =
    declaredTargets === undefined ? (declaredType ?? "any") : agentRuntimeTargetSummary(declaredTargets);
  if (declared.length === 0) {
    const typeCandidates = typed.length > 0;
    if (configured && allowedInstances.length === 0)
      throw runtimeSpawnError(
        "runtime_instance_not_allowed",
        `No runtime instance is allowed for this repository. Allowed instances: ${allowedNames}. ` +
          "Enable one with ha settings update --runtime-allowed-instance <instance-id>." +
          detail,
      );
    if (input.agent && !typeCandidates)
      throw runtimeSpawnError(
        "agent_runtime_unavailable",
        `Agent ${input.agent.id} requires ${targetSummary}, ` +
          "but no enabled instance of those runtime kinds is available on this node." +
          detail,
      );
    // A model constraint excluded every typed instance: name it whether it came from the
    // --model override or from the runtimes row binding each kind's model.
    const modelConstraint =
      declaredModel ??
      declaredTargets
        ?.filter((row) => row.model !== undefined && typed.some((instance) => instance.kindId === row.type))
        .map((row) => row.model)
        .join(", ");
    throw runtimeSpawnError(
      typeCandidates ? "agent_model_unavailable" : "agent_runtime_unavailable",
      (typeCandidates
        ? [
            "No enabled runtime instance declares model ",
            `${modelConstraint}`,
            "; add it to an instance or remove the Agent model declaration.",
          ].join("")
        : declaredModel
          ? [
              "No enabled runtime instance declares model ",
              `${declaredModel}`,
              "; no instance is compatible with runtime type ",
              targetSummary,
              ".",
            ].join("")
          : `No enabled runtime instance is compatible with runtime type ${targetSummary}.`) + detail,
    );
  }
  const ready = declared
    .filter(
      (instance) =>
        instance.authReadiness.status === "ready" || instance.authReadiness.code === "runtime_auth_not_checked",
    )
    .filter((instance) => {
      const now = input.now ?? new Date().toISOString();
      const health = input.health?.find((row) => row.instanceId === instance.instanceId),
        blockedUntil = effectiveProviderBlockedUntil(health, now),
        targetModel =
          declaredModel ??
          declaredTargets?.find((row) => row.type === instance.kindId)?.model ??
          (typeof instance.defaultModel === "string" && instance.defaultModel.trim().length > 0
            ? instance.defaultModel
            : undefined),
        modelQuotaBlocked =
          !input.chainMembershipOnly &&
          instance.quota !== undefined &&
          targetModel !== undefined &&
          findExhaustedSubscriptionQuotaWindow(instance.quota, now, { models: [targetModel] }) !== null;
      return !health?.frozen && blockedUntil === null && !modelQuotaBlocked;
    });
  if (ready.length === 0)
    throw runtimeSpawnError(
      "runtime_model_not_ready",
      (declaredModel
        ? `Runtime instances declare model ${declaredModel}, but none are authentication-ready.`
        : `Compatible runtime instances exist for ${targetSummary}, but none are authentication-ready.`) + detail,
    );
  const allowedRank = new Map(allowed.map((instanceId, index) => [instanceId, index])),
    load = input.dispatchState?.readActiveLoads() ?? new Map<string, number>();
  const strategy = input.agent?.selectionStrategy ?? input.selectionStrategy ?? "sticky",
    explicitOverride =
      input.requested !== undefined ||
      input.explicitlyRequested === true ||
      input.providerSessionId !== undefined ||
      input.agent?.instance !== undefined ||
      input.model !== undefined,
    preferredId = explicitOverride ? undefined : input.preferredInstanceId,
    avoidVendor = explicitOverride ? undefined : input.avoidVendor,
    sameVendor = (instance: RuntimeInstanceSummary): number =>
      avoidVendor !== undefined && runtimeVendorForKind(instance.kindId) === avoidVendor ? 1 : 0,
    ranks = new Map(ready.map((instance) => [instance.instanceId, runtimeInstanceRank(input, instance.instanceId)]));
  return [...ready]
    .sort((a, b) => {
      const left = ranks.get(a.instanceId)!,
        right = ranks.get(b.instanceId)!,
        leftLoad = load.get(a.instanceId) ?? 0,
        rightLoad = load.get(b.instanceId) ?? 0;
      return (
        (preferredId === undefined ? 0 : Number(b.instanceId === preferredId) - Number(a.instanceId === preferredId)) ||
        left.tier - right.tier ||
        sameVendor(a) - sameVendor(b) ||
        (strategy === "lru"
          ? leftLoad - rightLoad ||
            (input.dispatchState?.lastDispatchedAt.get(a.instanceId) ?? 0) -
              (input.dispatchState?.lastDispatchedAt.get(b.instanceId) ?? 0) ||
            left.rowIndex - right.rowIndex ||
            left.preferenceIndex - right.preferenceIndex ||
            right.modelTier - left.modelTier
          : left.rowIndex - right.rowIndex ||
            Number(leftLoad > 0) - Number(rightLoad > 0) ||
            compareRuntimeInstanceRank(left, right) ||
            leftLoad - rightLoad) ||
        (allowedRank.get(a.instanceId) ?? allowed.length) - (allowedRank.get(b.instanceId) ?? allowed.length)
      );
    })
    .map((instance) => instance.instanceId);
}

export type RuntimeInstanceSelectionRequest = Omit<
  Parameters<typeof resolveRuntimeInstanceCandidates>[0],
  "dispatchState"
> & { readonly dryRun?: boolean };

/** Select before launch: machine availability can change after the instance definition was written. */
export async function prepareRuntimeInstance<T>(
  input: Parameters<typeof resolveRuntimeInstanceCandidates>[0] & {
    readonly dryRun?: boolean;
    readonly selectRuntimeInstance?: (input: RuntimeInstanceSelectionRequest) => readonly string[];
  },
  prepare: (instanceId: string) => Promise<T>,
): Promise<{ readonly instanceId: string; readonly launch: T }> {
  const { dispatchState: _localState, selectRuntimeInstance, ...request } = input;
  const reasons: string[] = [],
    recoveryFailure: { error: unknown; count: number } = { error: null, count: 0 },
    candidates = selectRuntimeInstance
      ? selectRuntimeInstance({ ...request, unavailableReasons: reasons })
      : resolveRuntimeInstanceCandidates({ ...input, unavailableReasons: reasons });
  for (const instanceId of candidates) {
    try {
      if (!input.dryRun && (!selectRuntimeInstance || instanceId !== candidates[0]))
        input.dispatchState?.recordDispatch(instanceId);
      return { instanceId, launch: await prepare(instanceId) };
    } catch (error) {
      const code = (error as { readonly code?: string }).code;
      const recoveryFailureCode = code === "runtime_recovery_missing_dispatch" || code === "runtime_recovery_pending";
      const retryableInstanceError = [
        "runtime_instance_disabled",
        "runtime_capacity_exhausted",
        "runtime_instance_not_found",
        "runtime_installation_not_found",
        "runtime_credential_unavailable",
        "runtime_subscription_required",
        "runtime_subscription_invalid",
        "runtime_subscription_expired",
        "runtime_authentication_failed",
        "runtime_quota_unavailable",
        "runtime_refresh_token_invalid",
        "runtime_auth_in_progress",
        "runtime_auth_probe_failed",
        "invalid_runtime_model",
        // A machine can host several installations of one kind; an old build is a
        // per-installation unavailability, so automatic selection may try the next one.
        "minimum_version_not_met",
      ].includes(code ?? "");
      if (input.requested || input.providerSessionId || !code || (!retryableInstanceError && !recoveryFailureCode))
        throw error;
      if (recoveryFailureCode) {
        if (recoveryFailure.error === null) recoveryFailure.error = error;
        recoveryFailure.count += 1;
      }
      consumeKnownError(error);
      reasons.push(`${instanceId}: ${code}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (recoveryFailure.error !== null && recoveryFailure.count === candidates.length) throw recoveryFailure.error;
  throw runtimeSpawnError(
    "agent_runtime_unavailable",
    `No runtime launch is available. Candidates: ${reasons.join("; ")}`,
  );
}

/** Task-bound dispatches use injected context and reads admitted by their execution credential. */
export function taskQueryGuidance(taskId: string): string {
  return [
    "# 台账查询引导",
    `- 本任务的 task_plan.md 全文与 <task-context> 已注入上面的 mission，不必再读文件；` +
      `ha task read-set ${taskId} 点名的资料与 ha task show ${taskId} 的任务状态，信息不够时再查。` +
      `read-set 的 locator 是台账相对路径，worktree 里读不到，用 ha doc show --path <ledger path> --raw 打开：` +
      `任务 locator 是任务包目录，要打开包内文件（如 tasks/<package>/task_plan.md）；` +
      `decision 与 fact 的 locator 本身就是文件，照抄即可。资料不足时向 owner 报告具体缺项。`,
  ].join("\n");
}

/**
 * The unattended-session constraint every dispatch carries: a dispatched session has no one
 * reading its turn, so a provider question tool either blocks the run or (measured on Codex
 * 2026-10-21, task_936005e1) fails the turn outright. The ruling request has one channel — the
 * escalation CLI, which writes a structured artifact and stops — because a free-form final
 * message is not a machine-readable ask.
 * Progress has one file channel too, and it differs by audience because the write boundary does:
 * a worker owns its delivery report and `ha task progress append`, while a reviewer writes nothing
 * but the review report it was dispatched to produce (`runtime-execution-scope.ts`). The shared
 * line names neither command, so it stays true for both without advertising a write one of them
 * cannot make. The `__HARNESS_DISPATCH_ID__` token is rendered per dispatch, so the artifact path
 * is concrete.
 */
export const unattendedRulingContract = [
  "# 无人值守会话：不能提问",
  "- 本会话没有应答方。不要调用任何提问/等待用户输入的 provider 工具：没人会回答，turn 会空转或直接失败。",
  "- 进度写进本次派工要求你写的报告，不要用消息汇报。",
  '- 需要业主裁决时，必须执行 `ha task escalate <task-id> --question "<问题>" --option "<选项>" --recommend "<建议>" --reason "<原因>"`；`--option` 可重复。' +
    "该命令只接受本次派工凭据绑定的任务，并会写入 blocked 与结构化上报。",
  "- 仅在越出禁区、需要业主裁决、前提不成立或被其他任务卡住时上报；自己能决定的实现取舍自行处理，不要把普通问题交给业主。",
  '完整示例：`ha task escalate task_123 --question "Can this task change the shared fleet protocol?" --option "Keep the current boundary" --option "Expand the task scope" --recommend "Keep the current boundary" --reason "The protocol files are owned by another active task."`。',
  "- 完整记录会保留在 `artifacts/rulings/__HARNESS_DISPATCH_ID__.md`（schema `worker-escalation/v1`，status `awaiting`，含 taskId、dispatchId、executionId、question、options、recommendation、reason、createdAt）；可把额外证据写入此详情附件，但文件不能代替命令上报。",
  "- 命令成功后停止，不要反复重派。若仅留下无法解析的 ruling 文件，系统会显示文件路径与格式原因并停止重派；不要把它当作成功的命令上报。",
  '- 只有 owner/CEO 裁决后才会恢复：`ha task escalation resolve <task-id> --dispatch-id <dispatch-id> --answer "<答复>"`；下一次派工会收到答复。',
  "- 适用：越出禁区、需要裁决、前提不成立、被其他任务卡住；不适用：自己能决定的实现取舍。",
  "- 不需要裁决的取舍自己做完并在报告里说明理由；只有收不回或越权的动作才留给业主。",
].join("\n");

const unattendedReviewContract = [
  "# 无人值守会话：不能提问",
  "- 本会话没有应答方。不要调用任何提问/等待用户输入的 provider 工具。",
  "- 本次是只读评审派工，没有 worker 上报凭据；把进度、发现和无法完成评审的原因写入本次 review report，并通过评审命令收口。",
].join("\n");

/**
 * The plan-first opening every task-bound mission carries: the task's own task_plan.md injected
 * verbatim, so the worker starts from the contract instead of spending its first calls reading
 * the package (the measured waste this replaces: ~1,685 package-flipping calls across 206 worker
 * sessions over two days, 2026-10-19). Bodies are measured, not capped — over the production
 * ledger's 4,235 plans they run 4.3 KiB median, 8.8 KiB p90, 148 KiB max, and even the outlier
 * sits orders of magnitude below every dispatch provider's context window.
 */
export function taskPlanSection(planBody: string, packageRoot?: string): string {
  const lead =
    packageRoot === undefined
      ? "本任务的 task_plan.md 全文如下（已内嵌，不必再读文件）："
      : `Your task package is ${packageRoot}.\n本任务的 task_plan.md 全文如下（已内嵌，不必再读文件），按其完成本任务：`;
  return `${lead}\n\n${planBody.trim()}`;
}

/**
 * The standing Living Deliverable contract a non-lightweight task-bound dispatch carries: the task's
 * explainer page is the owner's live window into a running task — they do not read the worker
 * session and the task plan is a static cut from kickoff. The worker writes a first version right
 * after reading in, rewrites `#now` and appends to `#timeline` on every material change, and
 * freezes the page at closeout. Fixed text the daemon injects on every qualifying task mission
 * (derived, explicit-prompt, and fleet-edge alike); the task-explainer-html template carries the
 * authoring instructions. New tier-governed low-risk tasks owe no explainer page. Historical
 * tasks keep their creation-time profile behavior, including tasks whose risk tier was later
 * added independently of the original mission policy.
 * Non-task dispatches never see it.
 */
export function livingDeliverableProtocol(
  riskTier: string | null | undefined,
  taskClass?: string,
  profileId?: string | null,
  riskTierFlowVersion?: number | null,
): string | null {
  if (taskClass === "work") return null;
  const tierGoverned = riskTierFlowVersion === 1;
  if (tierGoverned ? riskTier === "low" : profileId === "lightweight") return null;
  return [
    "# Living Deliverable Protocol",
    "- `artifacts/explainer.html` 是业主在任务进行中看的实时说明页：业主不读你的 session，task_plan 只是开工时的计划，" +
      "这页是业主了解进展的唯一窗口。",
    "- 开工读完材料后先写第一版；之后每有实质进展、发现、方向变化或红转绿，就更新 `#now` 并在 `#timeline` 追加一条。" +
      "不要攒到收尾一次写。",
    "- 多用图说明（结构、流程、时序、前后对比、数据），写法见该文件顶部注释；章节除 `#now`/`#timeline` 外自由组织。",
    "- closeout 时冻结：结论与 closeout.md 一致，之后不再改动。",
  ].join("\n");
}

/** The whole PR-body contract a task mission still carries (dec_BB2BCE9F CH2): the framework
 * owns the credentialed channel, the body convention is the delivered repository's own. */
export const taskPrPublicationNote =
  "仅有任务包交付时直接 `ha task submit <task-id>`，不为台账制造代码 commit、push 或 PR；不得强加被忽略的台账路径。任务 owner 通过 `ha task complete <task-id>` 继续评审和销账。" +
  "最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实，再运行 `ha task push <task-id>`；daemon 在推送后创建或更新 PR，owner 的后续销账也走 `complete`。" +
  "正文遵循本仓库的 PR 规范，可用 `ha task push <task-id> --body-file <path>` 原样提交正文；正文和 closeout 中的机器派生交付事实从 submission 读取，不要手填或重新计算。" +
  "submit 后发布失败会写入推送回执和持久结算报告，可重跑 task push；无需用 task escalate 改变已冻结的评审生命周期。";

/**
 * The managed rework record of the iteration a re-dispatched worker must answer: the rendered
 * `returns/iteration-N.md` body when the task has advanced past iteration N, null on a first
 * dispatch (iteration 0). The rendered document stays the single storage of the instruction;
 * missions embed it verbatim instead of carrying a second copy.
 */
export function priorOwnerReturnBody(projection: TaskProjection, taskId: string): string | null {
  const read = projection.read(taskId),
    priorIteration = read.snapshot.task && read.snapshot.task.iteration > 0 ? read.snapshot.task.iteration - 1 : null;
  if (priorIteration === null || read.packagePath === null) return null;
  const body = projection
    .readDocument(`${read.packagePath}/returns/iteration-${String(priorIteration)}.md`)
    .document?.body.trim();
  return body ? body : null;
}

export function priorEscalationAnswer(projection: TaskProjection, taskId: string): string | null {
  return renderTaskEscalations(readTaskEscalations(projection, taskId));
}

/**
 * Who reviews this task's next submitted cut (dec_E369B861 CH3): the task's own reviewer override,
 * else the repository defaultReviewer. Named in the worker mission so the submitter knows whose
 * verdict the automatic review loop will run.
 */
export function taskReviewerNote(
  projection: TaskProjection,
  snapshot: ReturnType<TaskProjection["read"]>["snapshot"],
): string | null {
  const taskReviewer = snapshot.task?.reviewer,
    repositoryReviewer = taskReviewer ? undefined : projectedRepositorySettings(projection)?.roles?.defaultReviewer,
    agentId = taskReviewer ?? repositoryReviewer ?? "closeout-reviewer";
  return `本任务的提交将由评审员 ${agentId} 审查（${taskReviewer ? "任务指定" : repositoryReviewer ? "仓库默认" : "内置默认"}）。提交即自动派评审；预算未耗尽时 changes_requested 会回到本轮返工并携带评审报告，预算耗尽后由业主使用 ha task rework <task-id> --reason <why> 退回。`;
}

/** A proposal's author: the worker delivering a cut, or the reviewer judging someone else's cut. */
export type SelfIterationAudience = "delivery" | "review";

/**
 * The self-iteration closeout step: one dispatch ends with an evidence-backed proposal against the
 * Agent's own declaration, including what it deletes. It rides only dispatches whose declaration
 * mounts the `self-iteration` skill, so an Agent that never opted in carries no extra prompt text.
 * The skill mount is the whole opt-in (`dec_43F5EA40143C5BD729EF90D030` CH1): the framework adds no
 * second switch and no new write path for it.
 *
 * The two audiences differ only in WHERE the proposal lands, because the ledger already decides
 * that: a delivery dispatch owns its task package (`artifacts/reflections/`), while a reviewer may
 * write nothing but the review report it was dispatched to produce
 * (`runtime-execution-scope.ts:101,251-261`). Writing the proposal into that same report keeps the
 * reviewer's write surface unchanged and still freezes the proposal with the review the CEO reads.
 *
 * Timing follows from the same boundary: a delivery proposal must precede `ha task submit` (a
 * submitted round is frozen — `runtime-spawner.ts:298-306`), and a review proposal must precede
 * `ha task review-execution`, which is the write that registers the report.
 */
export function selfIterationCloseoutSection(
  taskId: string,
  mountedSkillIds: readonly string[],
  audience: SelfIterationAudience = "delivery",
): string | null {
  if (!mountedSkillIds.includes("self-iteration")) return null;
  const shared = [
    "按已挂载的 `self-iteration` skill 对**你自己的声明**提出一份有证据的改动提议，" +
      "必须同时列出删除项——没有删除项的提议视为熵增，应放弃或改写成预算中性的重写。",
    `- 你不能自己生效：提议由 owner/CEO 审核，再经中心单写 \`ha agent install --source <declaration> --expected-version <n>\` 落入声明。`,
    `- 取证：\`ha agent inspect <agent-id>\` 读当前声明与 expected-version；\`ha task dispatches ${taskId}\` 取本次 dispatchId。`,
    "- 范围：只改自己的声明面（instructions / prompts / skills / 工具脚本）；改他人声明、技能正文或门禁不在此授权内。",
  ];
  if (audience === "review")
    return [
      "# Self-iteration proposal (review)",
      "评审结束前，作为本次评审的最后一个动作：" + shared[0]!,
      "- 写入点：**本次评审本来就要写的那份 review report**，追加一节 `## Self-iteration proposal`；" +
        "不要新建第二个文件，也不要写 `artifacts/reflections/`（评审员对它没有写权限）。",
      "- 时机：**在 `ha task review-execution` 之前**——该命令登记的就是这份 report，之后本轮派工结束。",
      "- 与 verdict 的关系：提议**不影响** approved / changes_requested，也不是 finding；" +
        "不要因为要写提议而改变评审结论，也不要把提议写进 findings 表。",
      ...shared.slice(1),
    ].join("\n");
  return [
    "# Self-iteration closeout",
    "本轮交付最后一个动作：" + shared[0]!,
    "- 写入点：本任务包 `artifacts/reflections/__HARNESS_DISPATCH_ID__.md`；一次派工一份，多节点并发不互相覆盖。",
    "- 时机：**在 `ha task submit` 之前**。提交后本轮 cut 冻结，同任务的实现派工会被 `execution_frozen` 拒绝；" +
      "`done` 后没有 lease 可派，所以这是唯一能产出该提议的时刻。",
    ...shared.slice(1),
  ].join("\n");
}

/**
 * The write boundary every implementation mission states in prose: the dispatched checkout is the
 * only writable tree, and canonical main stays readable as a comparison source. It is context, not
 * an enforcement mechanism — the reviewer binding below already omits worker delivery contracts.
 */
const workerWorktreeBoundary = "# 写入边界\n只写自己的 worktree，不改主分支；主分支现有环境可读，可用于对比。";

const workerTimeContract = [
  "# 时间与节奏契约",
  "时间是一等约束：独立的检索与读写优先并行；内循环用秒级快校验，重验证留到提交前集中跑一次。参考时间只作建议，不得因此跳过必要验证或提前结束。",
].join("\n");

export function historicalTaskBudgetSecondsForClass(
  projection: Pick<TaskProjection, "list">,
  taskId: string,
  taskClass: string | undefined,
): number | null {
  if (!taskClass) return null;
  const durations: number[] = [],
    pageSize = 20;
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const history = projection.list({ status: "done", limit: pageSize, cursor });
    for (const row of history.rows) {
      if (row.taskId === taskId || row.snapshot.task?.taskClass !== taskClass) continue;
      const duration = row.snapshot.executions.reduce((total, { claimedAt, closedAt }) => {
        const elapsed = closedAt ? Date.parse(closedAt) - Date.parse(claimedAt) : 0;
        return elapsed > 0 ? total + elapsed : total;
      }, 0);
      if (duration > 0) durations.push(duration / 1_000);
    }
    cursor = history.page?.nextCursor ?? undefined;
    if (!cursor || durations.length >= 5) break;
  }
  if (durations.length < 5) return null;
  durations.sort((left, right) => left - right);
  return Math.ceil(durations[Math.ceil(durations.length * 0.75) - 1]! * 1.5);
}

/** Dynamic sections follow the dispatch action: review, delivery, or rework.
 * reviewerBinding is the spawner's existing review judgment; workers owe the delivery contracts. */
export function taskMissionSections(
  taskId: string,
  causalContext: string | null,
  riskTier: string | null | undefined,
  taskClass: string | undefined,
  ownerReturnBody: string | null,
  reviewerBinding: boolean,
  profileId?: string | null,
  riskTierFlowVersion?: number | null,
  reviewerNote: string | null = null,
  outputShape?: string | null,
  referenceBudgetSeconds: number | null = null,
): string[] {
  const timeSections = reviewerBinding ? [] : [workerTimeContract];
  if (!reviewerBinding && referenceBudgetSeconds !== null)
    timeSections.push(
      `# 参考时间预算\n同类历史任务 P75 × 1.5：约 ${referenceBudgetSeconds} 秒（仅供规划，不是超时或停止条件）。`,
    );
  const living = reviewerBinding
    ? null
    : livingDeliverableProtocol(riskTier, taskClass, profileId, riskTierFlowVersion);
  return [
    taskQueryGuidance(taskId),
    reviewerBinding ? unattendedReviewContract : unattendedRulingContract,
    ...timeSections,
    ...(reviewerBinding || outputShape === "task-package-artifact" ? [] : [workerWorktreeBoundary]),
    ...(reviewerBinding || reviewerNote === null ? [] : [reviewerNote]),
    ...(living === null ? [] : [living]),
    ...(reviewerBinding || outputShape === "task-package-artifact" ? [] : [taskPrPublicationNote]),
    ...(causalContext === null
      ? []
      : [
          reserveCausalContextBytes(
            causalContext,
            timeSections.reduce((bytes, section) => bytes + Buffer.byteLength(section) + 2, 0),
          ),
        ]),
    ...(reviewerBinding || ownerReturnBody === null
      ? []
      : [
          `# Owner rework instruction

${ownerReturnBody}`,
        ]),
  ];
}

/** An explicit task prompt carries the same action-specific sections as a derived mission, led by
 * the inlined plan when the caller supplies its body. */
export function explicitPromptMission(
  taskId: string | null,
  causalContext: string | null,
  prompt: string,
  riskTier: string | null | undefined = undefined,
  taskClass?: string,
  ownerReturnBody: string | null = null,
  reviewerBinding: boolean = false,
  planBody: string | null = null,
  profileId?: string | null,
  riskTierFlowVersion?: number | null,
  reviewerNote: string | null = null,
  outputShape?: string | null,
  referenceBudgetSeconds: number | null = null,
): string {
  return [
    ...(planBody === null ? [] : [taskPlanSection(planBody)]),
    ...(taskId === null
      ? causalContext === null
        ? []
        : [causalContext]
      : taskMissionSections(
          taskId,
          causalContext,
          riskTier,
          taskClass,
          ownerReturnBody,
          reviewerBinding,
          profileId,
          riskTierFlowVersion,
          reviewerNote,
          outputShape,
          referenceBudgetSeconds,
        )),
    prompt,
  ].join("\n\n");
}

/** The package root is named as the worker reaches it from `cwd`, the root it runs in; the plan
 * rides verbatim ahead of the sections. Reviewer bindings keep the task guidance but carry no
 * worker delivery contract. */
export function deriveTaskMission(
  rootDir: string,
  cwd: string,
  projection: TaskProjection,
  taskId: string,
  transition: "runtime.run" | "squad.run",
  missionName?: string,
  causalContext?: string | null,
  reviewerBinding: boolean = false,
  causalGitHistory?: GitHistoryPort | null,
): {
  readonly mission: string;
  readonly packageRoot: string;
  /** The plan body the mission inlines, handed to explicit-prompt assembly over the same projection. */
  readonly planBody: string;
} {
  const planDocument = assertTaskTransitionDocumentReady({
      rootDir,
      projection,
      taskId,
      slot: "task.plan",
      transition,
    }),
    packageRoot = workerLedgerPath(
      rootDir,
      cwd,
      path.resolve(resolveHarnessLayout(rootDir).authoredRoot, ...planDocument.packagePath.split("/")),
    ),
    missionDocument = missionName
      ? readMissionDocument(rootDir, projection, planDocument.packagePath, taskId, missionName)
      : null,
    snapshot = projection.read(taskId).snapshot,
    referenceBudgetSeconds = reviewerBinding
      ? null
      : historicalTaskBudgetSecondsForClass(projection, taskId, snapshot.task?.taskClass),
    causalContextResolved =
      causalContext === undefined
        ? assembleTaskCausalContext({
            projection,
            taskId,
            gitHistory: causalGitHistory ?? null,
          })
        : causalContext,
    outputShape = taskOutputShape(snapshot.task, presetSnapshotReader(projection)),
    mission = [
      taskPlanSection(planDocument.body, packageRoot),
      ...taskMissionSections(
        taskId,
        causalContextResolved,
        snapshot.task?.metadata?.riskTier,
        snapshot.task?.taskClass,
        reviewerBinding
          ? null
          : [priorOwnerReturnBody(projection, taskId), priorEscalationAnswer(projection, taskId)]
              .filter((value): value is string => value !== null)
              .join("\n\n") || null,
        reviewerBinding,
        snapshot.task?.metadata?.profileId,
        snapshot.task?.metadata?.riskTierFlowVersion,
        reviewerBinding ? null : taskReviewerNote(projection, snapshot),
        outputShape,
        referenceBudgetSeconds,
      ),
      ...(missionDocument ? [`# Mission: ${missionName}\n\n${missionDocument.trim()}`] : []),
    ].join("\n\n");
  return {
    packageRoot,
    mission,
    planBody: planDocument.body,
  };
}

/**
 * A dispatched task's mission and package root as the worker reaches them from `cwd`: an edge's come from its
 * mirrored package, a node that holds the ledger derives them from its projection. Remote sources
 * carry no plan body here — the caller reads it from the remote task context directly.
 */
export function missionAt(
  rootDir: string,
  cwd: string,
  source:
    | { readonly packageRoot: string; readonly mission: (packageRoot: string) => string }
    | {
        readonly projection: TaskProjection;
        readonly taskId: string;
        readonly missionName: string | undefined;
        readonly causalContext: string | null;
      },
  reviewerBinding: boolean = false,
): { readonly mission: string; readonly packageRoot: string; readonly planBody: string | null } {
  if ("projection" in source) {
    const derived = deriveTaskMission(
      rootDir,
      cwd,
      source.projection,
      source.taskId,
      "runtime.run",
      source.missionName,
      source.causalContext,
      reviewerBinding,
    );
    return { mission: derived.mission, packageRoot: derived.packageRoot, planBody: derived.planBody };
  }
  const packageRoot = workerLedgerPath(rootDir, cwd, source.packageRoot);
  return { packageRoot, mission: source.mission(packageRoot), planBody: null };
}

export function readMirroredMission(
  taskId: string,
  missionName: string,
  packageRoot: string,
  entries: { has(path: string): boolean },
  readLocalAuthoredDocument: (path: string) => string | null,
  edgeRuntimeError: (code: string, message: string) => Error,
): string {
  const name = runtimeMissionName(missionName),
    logicalPath = `${packageRoot}/artifacts/missions/${name}.md`;
  if (!entries.has(logicalPath))
    throw edgeRuntimeError(
      "runtime_mission_unavailable",
      `Task ${taskId} has no current mirrored mission at ${logicalPath}.`,
    );
  let body: string;
  try {
    body = readLocalAuthoredDocument(logicalPath) ?? "";
    if (!body) throw new Error("mission unavailable");
  } catch {
    throw edgeRuntimeError(
      "runtime_mission_unavailable",
      `Task ${taskId} mission ${name} is unreadable; ` + "run ha daemon fleet edge sync, then retry.",
    );
  }
  if (!body.trim()) throw edgeRuntimeError("runtime_mission_unavailable", `Task ${taskId} mission ${name} is empty.`);
  return body;
}

export function runtimeMissionName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(value))
    throw runtimeSpawnError(
      "invalid_runtime_mission",
      "Use --mission <name> with 1..64 lowercase letters, digits, or hyphens; path separators are forbidden.",
      {
        kind: "validation",
        entity: "runtime mission",
        field: "mission",
        actual: typeof value === "string" && /[/\\]/u.test(value) ? "path-like value" : "invalid mission id",
        expectation:
          "Expected a bare mission id. Publish the text as a mission document with " +
          "ha task artifact add <task-id> --source <file> --destination artifacts/missions/<name>.md, " +
          "then retry ha agent run <agent-id> --task <task-id> --mission <name>; " +
          "update a published mission at its package path with ha doc sync --submit --path <task-package>/artifacts/missions/<name>.md.",
      },
    );
  return value;
}

function readMissionDocument(
  rootDir: string,
  projection: TaskProjection,
  packagePath: string,
  taskId: string,
  missionName: string,
): string {
  const name = runtimeMissionName(missionName),
    logicalPath = `${packagePath}/artifacts/missions/${name}.md`,
    workspacePath = documentWorkspacePath(rootDir, logicalPath),
    read = projection.readDocument(logicalPath);
  if (read.watermark < read.sourceRevision || !read.document || !read.document.body.trim())
    throw runtimeSpawnError(
      "runtime_mission_unavailable",
      [
        `Task ${taskId} has no ready non-empty mission in the canonical projection at ${workspacePath}. `,
        `Publish it with ha task artifact add ${taskId} --source <file> --destination artifacts/missions/${name}.md, ` +
          `or if ${workspacePath} exists, run ha doc sync --submit --path ${workspacePath}; then retry.`,
      ].join(""),
    );
  return read.document.body;
}

/**
 * A task-bound mission authored before its checkout is resolved names the checkout with this
 * token; the spawner renders it once the dispatch's actual cwd (including a resumed reviewer's
 * inherited checkout) is known. Missions that carry no token are returned unchanged.
 */
export const workerRootPathToken = "<worker-root-path>";

/** Renders a mission's checkout paths against the resolved dispatch cwd. */
export function renderWorkerRootPaths(mission: string, cwd: string): string {
  return mission.includes(workerRootPathToken) ? mission.replaceAll(workerRootPathToken, cwd) : mission;
}

export function assembleTaskMission(input: {
  readonly mission: string;
  readonly progressSnapshot?: string | null;
  readonly repoId: string;
  readonly workerRoot: string;
  /** How the task worktree was checked out and prepared for this dispatch; null when it runs elsewhere. */
  readonly worktreeNote?: string | null;
  readonly taskId: string;
  readonly taskPackageRoot: string;
  readonly daemonRoute: RuntimeDaemonRoute;
  readonly runtimeActor: string;
}): string {
  return [
    "# Dispatch Preconditions",
    `Repository id: ${input.repoId}`,
    "Repository registration: enabled",
    `Worker repository root: ${input.workerRoot}`,
    ...(input.worktreeNote ? [input.worktreeNote] : []),
    `Canonical Task ID: ${input.taskId}`,
    `Task package root: ${input.taskPackageRoot}`,
    ...(input.daemonRoute.userRoot
      ? [`Daemon user root: ${input.daemonRoute.userRoot}`, `Daemon id: ${input.daemonRoute.daemonId}`]
      : []),
    `Daemon endpoint: ${input.daemonRoute.endpoint}`,
    `Runtime actor: ${input.runtimeActor}`,
    "The daemon route, repository selection, and runtime actor are already injected into the process environment.",
    ...(input.progressSnapshot ? [input.progressSnapshot] : []),
    "# Assigned Mission",
    input.mission,
  ].join("\n");
}

export function assembleScheduledMission(input: {
  readonly mission: string;
  readonly repoId: string;
  readonly workerRoot: string;
  readonly scheduleId: string;
  readonly mode: "detect" | "remediate";
  readonly claimFence: string;
  readonly daemonRoute: RuntimeDaemonRoute;
  readonly runtimeActor: string;
}): string {
  return [
    "# Dispatch Preconditions",
    `Repository id: ${input.repoId}`,
    "Repository registration: enabled",
    `Worker repository root: ${input.workerRoot}`,
    `Schedule id: ${input.scheduleId}`,
    `Schedule claim fence: ${input.claimFence}`,
    ...(input.daemonRoute.userRoot
      ? [`Daemon user root: ${input.daemonRoute.userRoot}`, `Daemon id: ${input.daemonRoute.daemonId}`]
      : []),
    `Daemon endpoint: ${input.daemonRoute.endpoint}`,
    `Runtime actor: ${input.runtimeActor}`,
    "The daemon route, repository selection, runtime actor, and Schedule claim are sealed into this launch.",
    // A detect occurrence runs with full command access in the canonical checkout: observing is what
    // it is for, so the boundary is stated here rather than enforced by a mode that also forbids reading.
    ...(input.mode === "detect"
      ? [
          "This is a detect occurrence: observe and report only. Run any command you need to read state, but do not modify, create or delete files in the repository, do not commit, and do not write to the ledger. Your report is your final message.",
        ]
      : []),
    "# Assigned Mission",
    input.mission,
  ].join("\n");
}

/** The mission a dispatch carries: derived from the task package, or an explicit prompt wrapped in the
 * same task guidance. Remote dispatches read every input from the center's serving cut, local ones from
 * the projection. */
export async function resolveRuntimeMission(input: {
  readonly rootDir: string;
  readonly cwd: string;
  readonly taskId: string | null;
  readonly projection: TaskProjection | null;
  readonly remoteTask: Awaited<ReturnType<RemoteRuntimePersistence["taskContext"]>> | null;
  readonly taskSnapshot: TaskLifecycleSnapshot | null;
  readonly missionName: string | undefined;
  readonly explicitMission: string | undefined;
  readonly reviewerBinding: boolean;
  readonly workspaceProgress?: RuntimeWorkspaceProgress;
  /** Pre-collected read-only Git history snapshot prepared outside the single-writer slot. */
  readonly causalGitHistory?: GitHistoryPort | null;
  readonly continuationSnapshotProvided?: boolean;
  readonly continuationRequested?: boolean;
  readonly lifecycleNode?: string | null;
}): Promise<{
  readonly taskMission: { readonly mission: string; readonly packageRoot: string } | null;
  readonly mission: string;
  readonly progressSnapshot: string | null;
  readonly outputShape: string | null;
}> {
  const { rootDir, cwd, taskId, remoteTask, taskSnapshot, missionName, explicitMission } = input,
    projection = input.projection!,
    outputShape =
      taskId === null || input.projection === null
        ? null
        : taskOutputShape(
            taskSnapshot?.task ?? projection.read(taskId).snapshot.task,
            presetSnapshotReader(projection),
          ),
    referenceBudgetSeconds =
      explicitMission === undefined || input.reviewerBinding || taskId === null
        ? null
        : remoteTask !== null
          ? (remoteTask.referenceBudgetSeconds ?? null)
          : historicalTaskBudgetSecondsForClass(
              projection,
              taskId,
              (taskSnapshot ?? projection.read(taskId).snapshot).task?.taskClass,
            ),
    causalContext =
      remoteTask === null
        ? taskId === null
          ? null
          : assembleTaskCausalContext({
              projection,
              taskId,
              gitHistory: input.causalGitHistory ?? null,
            })
        : remoteTask.causalContext,
    // The tier policy version and risk tier are frozen at creation: locally from the projection,
    // remotely from the center's serving read. Historical tasks without the policy version keep
    // the creation-time profile rule.
    missionRiskTier = remoteTask?.riskTier ?? taskSnapshot?.task?.metadata?.riskTier ?? null,
    // A re-dispatched worker answers the latest owner return, so its mission carries the managed
    // rework record verbatim — from the center's serving read remotely, from the projection
    // locally. Reviewers bind to a submitted cut instead, so their missions never carry it, and
    // the same binding omits the worker delivery contracts (living deliverable, PR publication)
    // from every task-bound assembly path.
    ownerReturnBody =
      taskId === null || input.reviewerBinding
        ? null
        : remoteTask !== null
          ? remoteTask.ownerReturnBody
          : [priorOwnerReturnBody(projection, taskId), priorEscalationAnswer(projection, taskId)]
              .filter((value): value is string => value !== null)
              .join("\n\n") || null,
    continuation =
      taskId === null
        ? null
        : (remoteTask?.continuationContext ??
          (projection
            ? latestRuntimeContinuationSeed(
                projection,
                taskId,
                taskSnapshot?.executions.map(({ executionId }) => executionId) ?? [],
              )
            : null)),
    taskMission = taskId
      ? missionAt(rootDir, cwd, remoteTask ?? { projection, taskId, missionName, causalContext }, input.reviewerBinding)
      : null;
  // Every task-bound assembly path inlines the plan (derived missions through deriveTaskMission,
  // explicit prompts through this body), so the guidance's "已注入" claim holds on each of them.
  const planBody = taskId === null ? null : (remoteTask?.planBody ?? taskMission?.planBody ?? null);
  const continuationSection =
      taskId === null || input.continuationSnapshotProvided || (continuation === null && !input.continuationRequested)
        ? null
        : runtimeProgressSnapshot({
            workspace: input.workspaceProgress,
            node: input.lifecycleNode ?? taskSnapshot?.task?.currentNode ?? "unavailable",
            classification: continuation?.lastConclusion?.split(":")[0] ?? null,
            reason: continuation?.lastConclusion ?? null,
          }),
    reviewerNote =
      taskId === null || input.reviewerBinding
        ? null
        : (remoteTask?.reviewerNote ??
          (projection ? taskReviewerNote(projection, taskSnapshot ?? projection.read(taskId).snapshot) : null)),
    baseMission =
      explicitMission === undefined
        ? (() => {
            const mission = taskMission?.mission ?? requiredRuntimeSpawnText(undefined, "prompt");
            return ownerReturnBody !== null && !mission.includes(ownerReturnBody)
              ? `${mission}\n\n# Owner rework instruction\n\n${ownerReturnBody}`
              : mission;
          })()
        : explicitPromptMission(
            taskId,
            causalContext,
            explicitMission,
            missionRiskTier,
            remoteTask?.taskClass ?? taskSnapshot?.task?.taskClass,
            ownerReturnBody,
            input.reviewerBinding,
            planBody,
            remoteTask?.profileId ?? taskSnapshot?.task?.metadata?.profileId,
            remoteTask?.riskTierFlowVersion ?? taskSnapshot?.task?.metadata?.riskTierFlowVersion,
            reviewerNote,
            outputShape,
            referenceBudgetSeconds,
          ),
    mission = renderWorkerRootPaths(baseMission, cwd);
  return {
    taskMission: taskMission === null ? null : { ...taskMission, mission },
    mission: mission,
    progressSnapshot: continuationSection,
    outputShape,
  };
}
