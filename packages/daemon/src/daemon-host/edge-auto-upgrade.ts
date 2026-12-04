import { existsSync } from "node:fs";
import path from "node:path";
import type { EdgeAutoUpgradePhase } from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { daemonBuildStamp } from "./build-identity.ts";
import { commitsMatch, DAEMON_RUNTIME_SCOPED_ENV_KEYS, resolveEdgeInstallRoot } from "./client/edge-upgrade-support.ts";
import { localDefaultBinding, localSystemActionBinding } from "./daemon-host-binding.ts";
import { localOnly } from "./daemon-host-status.ts";
import { observeDaemonOperation } from "./daemon-operation.ts";
import { countActiveDispatchStreams } from "./dispatch-stream.ts";
import {
  applyEdgeAutoUpgradeOperation,
  isEdgeUpgradeLockHeld,
  readEdgeAutoUpgradeDiagnostics,
  readEdgeAutoUpgradePolicy,
  recordEdgeAutoUpgradeDiagnostic,
  type EdgeAutoUpgradeDiagnostic,
  type EdgeAutoUpgradePersistedDiagnostic,
  type EdgeAutoUpgradePolicy,
} from "./edge-auto-upgrade-config.ts";
import type { FleetVersionWarning } from "./fleet/peer.ts";
import { requireAuthorizedHostAction } from "./host-action-authorization.ts";
import { startDetachedProcessChecked } from "./process-port.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

const FULL_COMMIT_HEX_PATTERN = /^[0-9a-f]{40}$/u;

export interface EdgeAutoUpgradeWarningSignal {
  readonly repoId: string;
  readonly centerBuildCommit: string;
  readonly localBuildCommit: string;
}

export interface EdgeAutoUpgradeRuntimeActivity {
  readonly activeRuntimeCount: number;
  readonly activeDispatchStreamCount: number;
}

export interface EdgeAutoUpgradeDecisionInput {
  readonly policy: EdgeAutoUpgradePolicy;
  readonly policyDiagnostic: EdgeAutoUpgradeDiagnostic;
  readonly localBuildCommit: string | null;
  readonly warnings: readonly EdgeAutoUpgradeWarningSignal[];
  readonly firstDriftObservedAtMs: number | null;
  readonly observedTargetCommit: string | null;
  readonly nowMs: number;
  readonly activity: EdgeAutoUpgradeRuntimeActivity;
  readonly lockHeld: boolean;
}

export interface EdgeAutoUpgradeDecision {
  readonly decision: EdgeAutoUpgradePhase;
  readonly shouldPauseAutoClaim: boolean;
  readonly targetCommit: string | null;
  readonly reason: string;
  readonly retryAtMs?: number | null;
}

export interface EdgeAutoUpgradeStatusSnapshot {
  readonly enabled: boolean;
  readonly configuration: EdgeAutoUpgradeDiagnostic;
  readonly configurationError?: string;
  readonly decision: EdgeAutoUpgradePhase;
  readonly targetCommit: string | null;
  readonly reason: string;
  readonly lockHeld: boolean;
  readonly blockedCommits: EdgeAutoUpgradePolicy["blockedCommits"];
  readonly lastAttempt: EdgeAutoUpgradePolicy["lastAttempt"];
  readonly stabilizeDelayMs: number;
  readonly maxAttemptsPerCommit: number;
  readonly activeRuntimeCount: number;
  readonly activeDispatchStreamCount: number;
  readonly recent: readonly EdgeAutoUpgradePersistedDiagnostic[];
}

export interface EdgeAutoUpgradeLaunchRequest {
  readonly targetCommit: string;
  readonly userRoot: string;
  readonly daemonId: string;
}

export interface EdgeAutoUpgradeLoopInput {
  readonly userRoot: string;
  readonly daemonId: string;
  readonly now: () => string;
  readonly localBuildCommit: () => string | null;
  readonly warnings: () => readonly EdgeAutoUpgradeWarningSignal[];
  readonly activity: () => EdgeAutoUpgradeRuntimeActivity;
  readonly isLockHeld?: (userRoot: string) => boolean;
  readonly launchUpgrade?: (request: EdgeAutoUpgradeLaunchRequest) => Promise<void>;
  readonly onPauseCleared?: () => void;
  readonly onDiagnostic?: (row: EdgeAutoUpgradePersistedDiagnostic) => void;
}

export interface EdgeAutoUpgradeLoop {
  readonly trigger: (reason: string) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly isAutoClaimPaused: () => string | null;
  readonly snapshot: () => EdgeAutoUpgradeStatusSnapshot;
  readonly diagnostics: () => readonly EdgeAutoUpgradePersistedDiagnostic[];
}

function codedAutoUpgradeError(message: string, code: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

const PAUSING_AUTO_CLAIM_PHASES = new Set<EdgeAutoUpgradePhase>(["draining", "launch"]);

function evaluateEdgeAutoUpgradePhase(input: EdgeAutoUpgradeDecisionInput): {
  readonly decision: EdgeAutoUpgradePhase;
  readonly targetCommit: string | null;
  readonly reason: string;
  readonly retryAtMs?: number | null;
} {
  if (input.policyDiagnostic !== "valid" || !input.policy.enabled) {
    return {
      decision: "disabled",
      targetCommit: null,
      reason: input.policyDiagnostic === "valid" ? "auto_upgrade_disabled" : `config_${input.policyDiagnostic}`,
    };
  }

  const driftedTargets = new Set<string>();
  for (const warning of input.warnings) {
    const localCommit = input.localBuildCommit ?? warning.localBuildCommit;
    const candidate = warning.centerBuildCommit.trim().toLowerCase();
    if (!candidate || commitsMatch(candidate, localCommit)) continue;
    driftedTargets.add(candidate);
  }

  if (driftedTargets.size === 0) {
    return {
      decision: "up_to_date",
      targetCommit: null,
      reason: "no_center_build_drift",
    };
  }

  if (driftedTargets.size > 1) {
    const targets = [...driftedTargets].sort().map((commit) => commit.slice(0, 12));
    return {
      decision: "deferred_conflict",
      targetCommit: null,
      reason: `conflicting_center_commits:${targets.join(",")}`,
    };
  }

  const targetCommit = [...driftedTargets][0]!;
  if (!FULL_COMMIT_HEX_PATTERN.test(targetCommit)) {
    return {
      decision: "circuit_broken",
      targetCommit,
      reason: "invalid_target_commit_sha",
    };
  }

  const blocked = input.policy.blockedCommits.find((entry) => commitsMatch(entry.commit, targetCommit));
  if (blocked) {
    if (blocked.circuitBroken || blocked.attempts >= input.policy.maxAttemptsPerCommit) {
      return {
        decision: "circuit_broken",
        targetCommit,
        reason: `circuit_broken:${blocked.lastFailureCode}`,
      };
    }
    if (blocked.nextRetryAt !== null) {
      const retryAtMs = Date.parse(blocked.nextRetryAt);
      if (Number.isFinite(retryAtMs) && input.nowMs < retryAtMs) {
        return {
          decision: "backoff",
          targetCommit,
          reason: `retry_backoff:${blocked.lastFailureCode}`,
          retryAtMs,
        };
      }
    }
  }

  if (input.lockHeld) {
    return {
      decision: "backoff",
      targetCommit,
      reason: "upgrade_lock_held",
    };
  }

  const firstSeenAtMs =
    input.observedTargetCommit === targetCommit && input.firstDriftObservedAtMs !== null
      ? input.firstDriftObservedAtMs
      : input.nowMs;
  const elapsedMs = Math.max(0, input.nowMs - firstSeenAtMs);
  if (input.policy.stabilizeDelayMs > 0 && elapsedMs < input.policy.stabilizeDelayMs) {
    return {
      decision: "waiting_delay",
      targetCommit,
      reason: "stabilize_delay_pending",
      retryAtMs: firstSeenAtMs + input.policy.stabilizeDelayMs,
    };
  }

  if (input.activity.activeRuntimeCount > 0 || input.activity.activeDispatchStreamCount > 0) {
    const { activeRuntimeCount, activeDispatchStreamCount } = input.activity;
    return {
      decision: "draining",
      targetCommit,
      reason: `active_work:runtimes=${activeRuntimeCount},streams=${activeDispatchStreamCount}`,
    };
  }

  return {
    decision: "launch",
    targetCommit,
    reason: "ready_to_upgrade",
  };
}

export function decideEdgeAutoUpgrade(input: EdgeAutoUpgradeDecisionInput): EdgeAutoUpgradeDecision {
  const result = evaluateEdgeAutoUpgradePhase(input);
  return {
    decision: result.decision,
    shouldPauseAutoClaim: PAUSING_AUTO_CLAIM_PHASES.has(result.decision) || result.reason === "upgrade_lock_held",
    targetCommit: result.targetCommit,
    reason: result.reason,
    ...(result.retryAtMs !== undefined ? { retryAtMs: result.retryAtMs } : {}),
  };
}

export async function defaultLaunchEdgeAutoUpgrade(
  request: EdgeAutoUpgradeLaunchRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const installRoot = resolveEdgeInstallRoot({ env });
  if (!installRoot) {
    throw codedAutoUpgradeError(
      "No source checkout containing scripts/install-source.{sh,ps1} was found for auto-upgrade.",
      "edge_install_root_missing",
    );
  }
  const distCli = path.join(installRoot, "packages", "cli", "dist", "cli", "src", "index.js");
  const srcCli = path.join(installRoot, "packages", "cli", "src", "index.ts");
  let cliEntry: string | null = null;
  if (existsSync(distCli)) cliEntry = distCli;
  else if (existsSync(srcCli)) cliEntry = srcCli;
  if (!cliEntry) {
    throw codedAutoUpgradeError(`No CLI entrypoint found under ${installRoot}.`, "edge_cli_entry_missing");
  }
  const childEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of DAEMON_RUNTIME_SCOPED_ENV_KEYS) delete childEnv[key];
  const logPath = path.join(path.resolve(request.userRoot), "logs", "edge-auto-upgrade.log");
  const cliArgs = [
    cliEntry,
    "edge",
    "upgrade",
    "--to",
    request.targetCommit,
    "--auto",
    "--install-root",
    installRoot,
    "--user-root",
    request.userRoot,
    "--daemon-id",
    request.daemonId,
    "--json",
  ];
  await startDetachedProcessChecked(process.execPath, cliArgs, childEnv, logPath, installRoot);
}

const defaultUpgradeLauncher = (request: EdgeAutoUpgradeLaunchRequest): Promise<void> =>
  defaultLaunchEdgeAutoUpgrade(request);

export function openEdgeAutoUpgradeLoop(input: EdgeAutoUpgradeLoopInput): EdgeAutoUpgradeLoop {
  const rows: EdgeAutoUpgradePersistedDiagnostic[] = [];
  const isLockHeld = input.isLockHeld ?? isEdgeUpgradeLockHeld;
  const launchUpgrade = input.launchUpgrade ?? defaultUpgradeLauncher;
  let closed = false;
  let pending: Promise<void> | null = null;
  let queuedReason: string | null = null;
  let launchInFlight = false;
  let firstDriftObservedAtMs: number | null = null;
  let observedTargetCommit: string | null = null;
  let scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDecision: EdgeAutoUpgradeDecision = {
    decision: "disabled",
    shouldPauseAutoClaim: false,
    targetCommit: null,
    reason: "not_evaluated",
  };
  let lastRecordedSignature: string | null = null;

  const clearScheduledTimer = (): void => {
    if (scheduledTimer !== null) {
      clearTimeout(scheduledTimer);
      scheduledTimer = null;
    }
  };

  const record = (row: EdgeAutoUpgradePersistedDiagnostic): void => {
    rows.push(row);
    if (rows.length > 200) rows.splice(0, rows.length - 200);
    input.onDiagnostic?.(row);
    recordEdgeAutoUpgradeDiagnostic(input.userRoot, row);
  };

  const evaluateCurrent = (): {
    readonly loaded: ReturnType<typeof readEdgeAutoUpgradePolicy>;
    readonly activity: EdgeAutoUpgradeRuntimeActivity;
    readonly lockHeld: boolean;
    readonly nowMs: number;
    readonly decision: EdgeAutoUpgradeDecision;
  } => {
    const loaded = readEdgeAutoUpgradePolicy(input.userRoot);
    const activity = input.activity();
    const lockHeld = launchInFlight || isLockHeld(input.userRoot);
    const nowIso = input.now();
    const parsedNow = Date.parse(nowIso);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const decision = decideEdgeAutoUpgrade({
      policy: loaded.policy,
      policyDiagnostic: loaded.diagnostic,
      localBuildCommit: input.localBuildCommit(),
      warnings: input.warnings(),
      firstDriftObservedAtMs,
      observedTargetCommit,
      nowMs,
      activity,
      lockHeld,
    });
    return { loaded, activity, lockHeld, nowMs, decision };
  };

  const scan = async (_reason: string): Promise<void> => {
    if (closed) return;
    clearScheduledTimer();
    const previousPause = lastDecision.shouldPauseAutoClaim;
    const { decision, nowMs } = evaluateCurrent();
    lastDecision = decision;

    if (
      decision.decision === "disabled" ||
      decision.decision === "up_to_date" ||
      decision.decision === "deferred_conflict" ||
      decision.decision === "circuit_broken"
    ) {
      if (decision.decision !== "circuit_broken") {
        firstDriftObservedAtMs = null;
        observedTargetCommit = null;
      }
    } else if (decision.targetCommit !== null && decision.targetCommit !== observedTargetCommit) {
      observedTargetCommit = decision.targetCommit;
      firstDriftObservedAtMs = nowMs;
    }

    const signature = `${decision.decision}:${decision.targetCommit ?? ""}:${decision.reason}`;
    if (signature !== lastRecordedSignature) {
      lastRecordedSignature = signature;
      record({
        decision: decision.decision,
        targetCommit: decision.targetCommit,
        reason: decision.reason,
        observedAt: input.now(),
      });
    }

    if (previousPause && !decision.shouldPauseAutoClaim) {
      input.onPauseCleared?.();
    }

    if (decision.decision === "launch" && decision.targetCommit) {
      const launchTarget = decision.targetCommit;
      const launchRequest: EdgeAutoUpgradeLaunchRequest = {
        targetCommit: launchTarget,
        userRoot: input.userRoot,
        daemonId: input.daemonId,
      };
      const onLaunched = (): EdgeAutoUpgradePersistedDiagnostic => ({
        decision: "launched",
        targetCommit: launchTarget,
        reason: "detached_edge_upgrade_spawned",
        observedAt: input.now(),
      });
      const onFailed = (error: unknown): EdgeAutoUpgradePersistedDiagnostic => ({
        decision: "launch_failed",
        targetCommit: launchTarget,
        reason: error instanceof Error ? error.message : String(error),
        observedAt: input.now(),
      });
      launchInFlight = true;
      let outcomeRow: EdgeAutoUpgradePersistedDiagnostic;
      try {
        outcomeRow = await launchUpgrade(launchRequest).then(onLaunched, onFailed);
      } finally {
        launchInFlight = false;
      }
      record(outcomeRow);
      return;
    }

    if (
      (decision.decision === "waiting_delay" || decision.decision === "backoff") &&
      typeof decision.retryAtMs === "number" &&
      Number.isFinite(decision.retryAtMs) &&
      !closed
    ) {
      const waitMs = Math.max(1, decision.retryAtMs - nowMs);
      scheduledTimer = setTimeout(() => {
        scheduledTimer = null;
        void trigger("delay-elapsed");
      }, waitMs);
      scheduledTimer.unref?.();
    }
  };

  const trigger = (reason: string): Promise<void> => {
    if (closed) return Promise.resolve();
    if (pending) {
      queuedReason = reason;
      return pending;
    }
    pending = (async () => {
      let nextReason: string | null = reason;
      while (!closed && nextReason !== null) {
        queuedReason = null;
        const currentReason = nextReason;
        const scanContext = { method: "edge.auto-upgrade.scan", actor: "daemon", phase: currentReason };
        await observeDaemonOperation(scanContext, () => scan(currentReason));
        nextReason = queuedReason;
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  };

  const close = async (): Promise<void> => {
    closed = true;
    clearScheduledTimer();
    await pending;
  };

  const snapshot = (): EdgeAutoUpgradeStatusSnapshot => {
    const { loaded, activity, lockHeld, decision } = evaluateCurrent();
    const persistedRecent = readEdgeAutoUpgradeDiagnostics(input.userRoot).slice(-20);
    return {
      enabled: loaded.policy.enabled,
      configuration: loaded.diagnostic,
      ...(loaded.error ? { configurationError: loaded.error } : {}),
      decision: decision.decision,
      targetCommit: decision.targetCommit,
      reason: decision.reason,
      lockHeld,
      blockedCommits: loaded.policy.blockedCommits,
      lastAttempt: loaded.policy.lastAttempt,
      stabilizeDelayMs: loaded.policy.stabilizeDelayMs,
      maxAttemptsPerCommit: loaded.policy.maxAttemptsPerCommit,
      activeRuntimeCount: activity.activeRuntimeCount,
      activeDispatchStreamCount: activity.activeDispatchStreamCount,
      recent: persistedRecent.length > 0 ? persistedRecent : rows.slice(-20),
    };
  };

  const isAutoClaimPaused = (): string | null => {
    const { decision } = evaluateCurrent();
    if (!decision.shouldPauseAutoClaim) return null;
    return `edge auto-upgrade (${decision.decision}): ${decision.reason}`;
  };

  return {
    trigger,
    close,
    isAutoClaimPaused,
    snapshot,
    diagnostics: () => rows,
  };
}

export function openDaemonEdgeAutoUpgradeService(input: {
  readonly userRoot: string;
  readonly daemonId: string;
  readonly now: () => string;
  readonly fleetVersionWarnings: ReadonlyMap<string, FleetVersionWarning>;
  readonly edgeRuntimeOwners: ReadonlyMap<string, { readonly activeRuntimeCount: () => number }>;
  readonly remoteEdgeRoots: () => readonly string[];
  readonly autoClaimInFlightCount: () => number;
  readonly onAutoClaimResume: () => void;
}) {
  const readWarnings = (): readonly EdgeAutoUpgradeWarningSignal[] => {
    const warnings: EdgeAutoUpgradeWarningSignal[] = [];
    for (const [repoId, warning] of input.fleetVersionWarnings) {
      warnings.push({
        repoId,
        centerBuildCommit: warning.centerBuildCommit,
        localBuildCommit: warning.localBuildCommit,
      });
    }
    return warnings;
  };
  const loop = openEdgeAutoUpgradeLoop({
    userRoot: input.userRoot,
    daemonId: input.daemonId,
    now: input.now,
    localBuildCommit: () => daemonBuildStamp().commit,
    warnings: readWarnings,
    activity: () => {
      let activeRuntimes = input.autoClaimInFlightCount();
      for (const owner of input.edgeRuntimeOwners.values()) {
        activeRuntimes += owner.activeRuntimeCount();
      }
      const uniqueRoots = new Set(input.remoteEdgeRoots().map((rootDir) => path.resolve(rootDir)));
      let activeDispatchStreams = 0;
      for (const rootDir of uniqueRoots) {
        activeDispatchStreams += countActiveDispatchStreams(rootDir);
      }
      return { activeRuntimeCount: activeRuntimes, activeDispatchStreamCount: activeDispatchStreams };
    },
    onPauseCleared: input.onAutoClaimResume,
  });
  return {
    loop,
    configure: async (request: unknown, auth: DaemonAuthenticationContext): Promise<JsonObject> => {
      localOnly(auth);
      return await executeEdgeAutoUpgradeConfigure({
        userRoot: input.userRoot,
        request,
        authorize: async (operation) => {
          const fallback = () => Promise.resolve(localDefaultBinding(auth));
          const binding = await localSystemActionBinding(input.userRoot, "edge-auto-upgrade", auth, fallback);
          const authRequest = {
            kind: "edge-auto-upgrade" as const,
            binding,
            actionId: `edge-auto-upgrade:${operation}`,
            evaluatedAtCut: "edge-auto-upgrade:local",
          };
          return (await requireAuthorizedHostAction(authRequest)) as unknown as JsonObject;
        },
        triggerLoop: (reason) => loop.trigger(reason),
        triggerAutoClaimResumed: input.onAutoClaimResume,
        snapshot: () => loop.snapshot(),
        now: input.now,
      });
    },
  };
}

export async function executeEdgeAutoUpgradeConfigure(input: {
  readonly userRoot: string;
  readonly request: unknown;
  readonly authorize: (operation: "status" | "enable" | "disable" | "unblock") => Promise<JsonObject>;
  readonly triggerLoop: (reason: string) => Promise<void>;
  readonly triggerAutoClaimResumed: () => void;
  readonly snapshot: () => EdgeAutoUpgradeStatusSnapshot;
  readonly now: () => string;
}): Promise<JsonObject> {
  if (input.request === null || typeof input.request !== "object" || Array.isArray(input.request)) {
    throw codedAutoUpgradeError("edge auto-upgrade request must be an object.", "invalid_request");
  }
  const req = input.request as Record<string, unknown>;
  const operation = req.operation;
  if (operation !== "status" && operation !== "enable" && operation !== "disable" && operation !== "unblock") {
    throw codedAutoUpgradeError("operation must be one of status, enable, disable, unblock.", "invalid_request");
  }
  const commit = typeof req.commit === "string" ? req.commit : undefined;
  const stabilizeDelayMs = typeof req.stabilizeDelayMs === "number" ? req.stabilizeDelayMs : undefined;
  const authorizationDecision = await input.authorize(operation);
  if (operation === "status") {
    await input.triggerLoop("rpc-status");
    return {
      ok: true,
      command: "edge-auto-upgrade-status",
      ...(input.snapshot() as unknown as JsonObject),
      authorizationDecision,
    };
  }
  let applied: ReturnType<typeof applyEdgeAutoUpgradeOperation>;
  try {
    applied = applyEdgeAutoUpgradeOperation(input.userRoot, operation, {
      ...(commit !== undefined ? { commit } : {}),
      ...(stabilizeDelayMs !== undefined ? { stabilizeDelayMs } : {}),
      now: input.now(),
    });
  } catch (error) {
    throw codedAutoUpgradeError(error instanceof Error ? error.message : String(error), "invalid_request");
  }
  await input.triggerLoop("rpc-wake");
  if (operation === "disable") input.triggerAutoClaimResumed();
  return {
    ok: true,
    command: `edge-auto-upgrade-${operation}`,
    activation: "woken",
    unblockedCommits: applied.unblockedCommits,
    ...(input.snapshot() as unknown as JsonObject),
    authorizationDecision,
  };
}
