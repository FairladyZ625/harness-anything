import { consumeKnownError, readDaemonRegistry, type FleetDeviceLoginNotice } from "@harness-anything/kernel";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import { hostCodedError } from "./daemon-host-errors.ts";
import { exponentialBackoffMs, runDaemonRetry } from "./daemon-retry.ts";
import {
  identityNodeRegistry,
  prepareFleetCenterAdmission,
  startFleetCenterAdmission,
} from "./fleet-center-admission.ts";
import { readFleetCenterConfig } from "./fleet-center-config.ts";
import { rebindCenterRelocationRouting } from "./fleet/center-relocation-command.ts";
import { createHostContextSwitchoverControl } from "./fleet/center-switchover-transport.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

export interface SavedFleetCenterRestoreOutcome {
  readonly restoreFailed: boolean;
  readonly retryable?: boolean;
}

interface SavedFleetCenterRestoreDependencies {
  readonly prepareAdmission?: typeof prepareFleetCenterAdmission;
  readonly startAdmission?: typeof startFleetCenterAdmission;
}

interface SavedFleetCenterRestoreRetryOptions {
  readonly hostContext: DaemonHostApiContext;
  readonly announceStandbyIfReady: (repoId: string, rootDir: string) => void;
  readonly signal: AbortSignal;
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly random?: number;
  readonly restore?: (
    hostContext: DaemonHostApiContext,
    announceStandbyIfReady: (repoId: string, rootDir: string) => void,
  ) => Promise<SavedFleetCenterRestoreOutcome>;
}

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function errorChainContainsCode(error: unknown, targetCode: string): boolean {
  const seen = new Set<unknown>();
  let cursor: unknown = error;
  for (let depth = 0; depth < 8 && cursor !== null && cursor !== undefined && !seen.has(cursor); depth += 1) {
    seen.add(cursor);
    if (errorCodeOf(cursor) === targetCode) return true;
    cursor = typeof cursor === "object" && "cause" in cursor ? (cursor as { readonly cause?: unknown }).cause : null;
  }
  return false;
}

export async function restoreSavedFleetCenter(
  hostContext: DaemonHostApiContext,
  announceStandbyIfReady: (repoId: string, rootDir: string) => void,
  deps?: SavedFleetCenterRestoreDependencies,
): Promise<SavedFleetCenterRestoreOutcome> {
  const { input, host, oidc, accessAdmin, triggerCenterReviewFallback } = hostContext;
  if (hostContext.closing || hostContext.closeSignal.aborted || hostContext.fleetCenter !== null) {
    return { restoreFailed: false };
  }
  const prepareAdmission = deps?.prepareAdmission ?? prepareFleetCenterAdmission;
  const startAdmission = deps?.startAdmission ?? startFleetCenterAdmission;
  try {
    const config = readFleetCenterConfig(input.userRoot, input.daemonId);
    if (!config) return { restoreFailed: false };
    const authorityRepo = readDaemonRegistry({ userRoot: input.userRoot }).repos.find(
      (repo) =>
        repo.repoId === config.repoId &&
        repo.state === "enabled" &&
        repo.mode !== "remote-proxy" &&
        repo.canonicalRoot !== null,
    );
    if (!authorityRepo)
      throw hostCodedError("repo_namespace_unknown", "Saved fleet center authority repository is not enabled.");
    const started = await startAdmission(
      await prepareAdmission({
        host,
        storage: input.storage,
        buildDraining: input.buildDraining,
        onDeliverySettled: input.onRepoStatusChange,
        onNodeDisconnected: (nodeId) => {
          void hostContext.scheduleScheduler.notifyNodeDisconnected(nodeId).catch(consumeKnownError);
          triggerCenterReviewFallback?.("fleet-node-disconnected");
        },
        recordTraffic: input.recordTraffic,
        onRequestStarted: input.onFleetRequestStarted,
        onRequestSettled: input.onFleetRequestSettled,
        ...(input.authenticateExecutionPrincipal && {
          authenticateExecutionPrincipal: input.authenticateExecutionPrincipal,
        }),
        userRoot: input.userRoot,
        writerEpochLease: hostContext.writerEpochLease,
        onSwitchoverControl: createHostContextSwitchoverControl(
          hostContext,
          config.stateRoot,
          rebindCenterRelocationRouting,
        ),
        payload: config,
        nodes: {
          ...identityNodeRegistry(hostContext.authorizationCenter),
          loginAuthority: (nodeId) => oidc.discovery(nodeId),
          ...(oidc.revokeDeviceSessions && {
            revokeDeviceSessions: (nodeId: string) => oidc.revokeDeviceSessions!(nodeId),
          }),
          ...(oidc.receiveDeviceNotice && {
            deviceLoginNotice: (nodeId: string, personId: string, notice: FleetDeviceLoginNotice) =>
              oidc.receiveDeviceNotice!(nodeId, personId, notice),
          }),
          verifyHuman: (auth) => oidc.bind(auth),
          ...(oidc.bindReplica && { verifyReplica: (auth: DaemonAuthenticationContext) => oidc.bindReplica!(auth) }),
          createMemberEdgeJoin: (repos, person, token) => accessAdmin.createMemberEdgeJoin(repos, person, token),
          edgeJoinStatus: (edgeJoinInput) => accessAdmin.edgeJoinStatus(edgeJoinInput),
          edgeJoin: (edgeJoinInput) =>
            accessAdmin.admitEdgeJoin({
              joinId: edgeJoinInput.joinId,
              inviteToken: edgeJoinInput.inviteToken,
              ...(edgeJoinInput.recovery ? { recovery: edgeJoinInput.recovery } : {}),
              accessToken: edgeJoinInput.accessToken,
            }),
        },
      }),
    );
    if (hostContext.closing || hostContext.closeSignal.aborted || hostContext.fleetCenter !== null) {
      await started.center.close().catch(consumeKnownError);
      return { restoreFailed: false };
    }
    hostContext.fleetCenter = started.center;
    void host.attachmentsSettled().then(() => {
      triggerCenterReviewFallback?.("fleet-center-restored");
      if (authorityRepo.mode === "remote-edge" && authorityRepo.canonicalRoot)
        announceStandbyIfReady(authorityRepo.repoId, authorityRepo.canonicalRoot);
    });
    await accessAdmin.resumeEdgeJoinTunnels(started.center.port);
    return { restoreFailed: false };
  } catch (error) {
    if (hostContext.closing || hostContext.closeSignal.aborted) {
      return { restoreFailed: false };
    }
    const retryable = errorChainContainsCode(error, "EADDRNOTAVAIL");
    const code = retryable ? "EADDRNOTAVAIL" : errorCodeOf(error);
    input.recordLifecycle?.({
      event: "fleet_center_restore_failed",
      ...(code ? { code } : {}),
      error: error instanceof Error ? error.message : String(error),
    });
    return { restoreFailed: true, retryable };
  }
}

/** Retries saved fleet-center binding with cancellable exponential backoff after transient EADDRNOTAVAIL failures. */
export function startSavedFleetCenterRestoreRetry(options: SavedFleetCenterRestoreRetryOptions): Promise<void> {
  const {
    hostContext,
    announceStandbyIfReady,
    signal,
    baseMs = daemonProtocolFleetPolicy.defaultValue.transport.connectTimeoutMs,
    maxMs = daemonProtocolFleetPolicy.defaultValue.fleet.edgeBackoffMaxMs,
    random,
    restore = restoreSavedFleetCenter,
  } = options;
  if (signal.aborted || hostContext.closing || hostContext.fleetCenter !== null) {
    return Promise.resolve();
  }
  // Startup already attempted restore once; wait one backoff interval before the first retry.
  let initialFailurePending = true;
  let restorePass = 0;

  return runDaemonRetry<SavedFleetCenterRestoreOutcome>({
    signal,
    run: async () => {
      if (initialFailurePending) {
        return { restoreFailed: true };
      }
      if (signal.aborted || hostContext.closing || hostContext.fleetCenter !== null) {
        return { restoreFailed: false };
      }
      const passNumber = ++restorePass;
      const outcome = await restore(hostContext, announceStandbyIfReady);
      if (!outcome.restoreFailed && hostContext.fleetCenter !== null) {
        hostContext.input.recordLifecycle?.({
          event: "diagnostics",
          service: "fleet-center-restore",
          outcome: "restored",
          ok: true,
          attempt: passNumber,
        });
      }
      return outcome;
    },
    retryDelay: (settled, attempt) => {
      if (!settled.ok || !settled.value.restoreFailed) {
        return null;
      }
      if (signal.aborted || hostContext.closing || hostContext.fleetCenter !== null) {
        return null;
      }
      const waitingInitialDelay = initialFailurePending;
      initialFailurePending = false;
      if (!waitingInitialDelay && !settled.value.retryable) {
        return null;
      }
      return exponentialBackoffMs({
        attempt,
        baseMs,
        maxMs,
        ...(random === undefined ? {} : { random }),
      });
    },
  }).then(
    () => undefined,
    (error: unknown) => {
      if (signal.aborted || hostContext.closing) {
        return;
      }
      hostContext.input.recordLifecycle?.({
        event: "diagnostics",
        service: "fleet-center-restore",
        outcome: "retry_aborted",
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
}
