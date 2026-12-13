import {
  stableStringify,
  executionCredentialRejected,
  runtimeExecutionLifetimeMs,
  type AuthorizationProvider,
  type PruneExpiredExecutionClientsOptions,
  type PruneExpiredExecutionClientsReceipt,
  type RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";
import { isAuthorizationTransportFailure, authorizationUnavailableFailure } from "./authorization-provider.ts";
export { runtimeExecutionLifetimeMs, executionCredentialRejected } from "@harness-anything/kernel";
export type {
  PruneExpiredExecutionClientsOptions,
  PruneExpiredExecutionClientsReceipt,
  RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";

type RuntimeExecutionCredentialAuthority = {
  readonly provider: AuthorizationProvider;
  readonly accessToken: string;
};

function executionProvider(center: RuntimeExecutionCredentialAuthority, fetchPort?: typeof fetch) {
  if (fetchPort !== undefined && center.provider.withFetchPort) return center.provider.withFetchPort(fetchPort);
  return center.provider;
}

export function issueRuntimeExecutionCredential(
  center: RuntimeExecutionCredentialAuthority,
  principal: RuntimeExecutionPrincipal,
  fetchPort?: typeof fetch,
): Promise<string> {
  return executionProvider(center, fetchPort).issueExecutionCredential(center.accessToken, principal);
}
export function authenticateRuntimeExecutionCredential(
  center: RuntimeExecutionCredentialAuthority,
  credential: string,
  fetchPort?: typeof fetch,
): Promise<RuntimeExecutionPrincipal> {
  return executionProvider(center, fetchPort)
    .authenticateExecutionCredential(center.accessToken, credential)
    .catch(executionCredentialRecovery);
}
/**
 * The runtime credential entry used before any repository action. A cold center token is a
 * pre-execution identity lookup: its transport failure is retryable, unlike an Admin write whose
 * response may already have applied.
 */
export async function authenticateRuntimeExecutionPrincipal(
  center: () => Promise<RuntimeExecutionCredentialAuthority>,
  credential: string,
  fetchPort?: typeof fetch,
): Promise<RuntimeExecutionPrincipal> {
  try {
    return await authenticateRuntimeExecutionCredential(await center(), credential, fetchPort);
  } catch (error) {
    if (!isAuthorizationTransportFailure(error)) throw error;
    throw authorizationUnavailableFailure(error, "authenticating the runtime execution credential");
  }
}
export function readRuntimeExecutionPrincipal(
  center: RuntimeExecutionCredentialAuthority,
  dispatchId: string,
  fetchPort?: typeof fetch,
  options?: {
    readonly hostSettlement?: boolean;
    readonly hostSettlementFallback?: RuntimeExecutionPrincipal;
  },
): Promise<RuntimeExecutionPrincipal> {
  return executionProvider(center, fetchPort)
    .readExecutionPrincipal(center.accessToken, dispatchId, options)
    .catch(executionCredentialRecovery);
}

function executionCredentialRecovery(error: unknown): never {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "execution_credential_rejected" &&
    (error as { readonly executionRejectionReason?: unknown }).executionRejectionReason === "revoked"
  ) {
    const role = (error as { readonly executionRejectionRole?: RuntimeExecutionPrincipal["role"] })
      .executionRejectionRole;
    error.message +=
      role === "reviewer"
        ? " The reviewer dispatch write lease has been revoked or cleared on the authority; do not retry registration with this credential—ask the task owner or operator to inspect dispatch status or issue a fresh review dispatch."
        : " If the task was submitted, its write lease has ended: ask the CEO to sync the remaining documents " +
          "or return the task for rework. Do not retry document writes with this credential.";
  }
  throw error;
}
/** A queued publication must still match its provider's current execution identity. */
export async function verifyRuntimeExecutionPrincipal(
  center: RuntimeExecutionCredentialAuthority,
  principal: RuntimeExecutionPrincipal,
  fetchPort?: typeof fetch,
): Promise<void> {
  const current = await readRuntimeExecutionPrincipal(center, principal.dispatchId, fetchPort);
  if (stableStringify(current) !== stableStringify(principal)) throw executionCredentialRejected();
}

/** Preserve the existing node-held lease; local workers hold their runtime's agent lease. */
export function runtimeExecutionActor(p: RuntimeExecutionPrincipal) {
  return {
    principal: { personId: p.personId },
    executor:
      p.source !== "local" && (p.role === "implementation" || p.role === "coordinator")
        ? null
        : { kind: "agent" as const, id: `runtime-session:${p.runtimeSessionId}` },
  };
}

const activeExecutionClientSweeps = new WeakMap<object, Promise<void> | null>();

export const steadyStateExecutionClientSweepOptions = Object.freeze({
  maxDeletes: 25,
  maxPages: 2,
});

export function pruneExpiredRuntimeExecutionClients(
  center: RuntimeExecutionCredentialAuthority,
  options?: PruneExpiredExecutionClientsOptions,
  fetchPort?: typeof fetch,
): Promise<PruneExpiredExecutionClientsReceipt | null> {
  const provider = executionProvider(center, fetchPort);
  if (!provider.pruneExpiredExecutionClients) return Promise.resolve(null);
  return provider.pruneExpiredExecutionClients(center.accessToken, options);
}

/**
 * Bounded, single-flight steady-state cleanup triggered on terminal runtime settlement.
 * Retains a 12h post-expiry grace window (`runtimeExecutionLifetimeMs`) so edge hosts finishing
 * long-running dispatches can still complete `hostSettlement` after the live worker TTL expires.
 */
export function triggerExpiredRuntimeExecutionClientSweep(
  center: () => Promise<RuntimeExecutionCredentialAuthority>,
  nowMs = Date.now(),
): Promise<void> {
  const existing = activeExecutionClientSweeps.get(center);
  if (existing) return existing;
  const sweep = (async () => {
    const authority = await center();
    await pruneExpiredRuntimeExecutionClients(authority, {
      ...steadyStateExecutionClientSweepOptions,
      nowMs: nowMs - runtimeExecutionLifetimeMs,
    });
  })()
    .catch((error: unknown) => {
      console.error("[runtime-execution-credential-gc] expired execution client sweep failed:", error);
    })
    .finally(() => {
      activeExecutionClientSweeps.set(center, null);
    });
  activeExecutionClientSweeps.set(center, sweep);
  return sweep;
}
