import { executionCredentialRejected } from "@harness-anything/kernel/internal/ports/runtime-execution-credential.ts";
import { managedClientScopePolicy } from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import type {
  AuthorizationProvider,
  PruneExpiredExecutionClientsOptions,
  PruneExpiredExecutionClientsReceipt,
  RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";
import type { KeycloakAuthorityRuntime } from "./authority-runtime.ts";
import {
  ExecutionCapabilityAuthority,
  isValidExecutionPrincipal,
  parseCapabilityToken,
  type ExecutionFenceSnapshot,
} from "./execution-capability-token.ts";

interface ExecutionCenter {
  readonly url: string;
  readonly realm: string;
  readonly resourceServerClientId?: string;
  readonly accessToken: string;
  readonly provider: Pick<AuthorizationProvider, "readNode">;
  readonly runtime?: KeycloakAuthorityRuntime;
  /** The policy adapter's one Admin REST boundary, including its 401 refresh policy. */
  readonly request: (path: string, init?: RequestInit, allowNotFound?: boolean) => Promise<Response>;
}
export type ExecutionCleanupCenter = Pick<ExecutionCenter, "request">;
const clientPrefix = "harness-execution-";
const defaultPrunePageSize = 100;
const maxPrunePageSize = 500;
const deleteChunk = 8;

type ExistingExecutionClient = {
  readonly id?: unknown;
  readonly clientId?: unknown;
  readonly enabled?: unknown;
  readonly attributes?: unknown;
};

/** Explicit failure sentinel for malformed legacy client metadata during GC. */
const unreadableExecutionPrincipal = Symbol("unreadable-execution-principal");

function storedExecutionPrincipal(
  attributes: unknown,
): Record<string, unknown> | null | typeof unreadableExecutionPrincipal {
  if (typeof attributes !== "object" || attributes === null) return null;
  const raw = (attributes as { readonly harness_execution?: unknown }).harness_execution;
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return unreadableExecutionPrincipal;
  }
}

function capabilityAuthorityFor(center: ExecutionCenter): ExecutionCapabilityAuthority {
  if (!center.runtime) {
    throw executionCredentialRejected("authentication", {
      detail: "Execution capability runtime is not bound to this authority.",
    });
  }
  return center.runtime.executionCapabilities;
}

function issuerFor(center: Pick<ExecutionCenter, "url" | "realm">): string {
  return `${center.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(center.realm)}`;
}

function audienceFor(center: Pick<ExecutionCenter, "resourceServerClientId">): string {
  return center.resourceServerClientId ?? "harness-center";
}

/**
 * Issues a locally signed Ed25519 Capability Token bound to resource scope and active write fences
 * (`claimFence`, `writerEpoch`, `policyEpoch`) with zero Keycloak Postgres client creation.
 */
export async function issueRuntimeExecutionCredential(
  center: ExecutionCenter,
  principal: RuntimeExecutionPrincipal,
  nowMs?: number,
): Promise<string> {
  return capabilityAuthorityFor(center).issue({
    issuer: issuerFor(center),
    audience: audienceFor(center),
    principal,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
}

/**
 * Verifies a worker dispatch Capability Token locally via Ed25519 signature + revocation epoch
 * + bounded node status cache with zero per-RPC Keycloak `client_credentials` token minting.
 */
export async function authenticateRuntimeExecutionCredential(
  center: ExecutionCenter,
  credential: string,
  options?: { readonly nowMs?: number; readonly currentFence?: ExecutionFenceSnapshot },
): Promise<RuntimeExecutionPrincipal> {
  const nowMs = options?.nowMs ?? Date.now();
  if (!parseCapabilityToken(credential)) throw executionCredentialRejected("authentication");
  const { principal } = await capabilityAuthorityFor(center).verify({
    credential,
    audience: audienceFor(center),
    issuer: issuerFor(center),
    nowMs,
    ...(options?.currentFence ? { currentFence: options.currentFence } : {}),
  });
  if (typeof principal.source === "object" && principal.source.kind === "node") {
    const nodeId = principal.source.nodeId;
    const jwks = center.runtime?.jwks;
    const cachedNode = jwks?.getCachedNodeStatus(center.url, center.realm, nodeId, nowMs);
    if (cachedNode !== undefined) {
      if (!cachedNode.active || cachedNode.personId !== principal.personId) {
        throw executionCredentialRejected("scope", {
          dispatchId: principal.dispatchId,
          role: principal.role,
          detail: `Node ${nodeId} ownership moved away from ${principal.personId} (current owner: ${cachedNode.personId || "unassigned"}).`,
        });
      }
      return principal;
    }
    const node = await center.provider.readNode(center.accessToken, nodeId);
    const active = node !== undefined && node.state === "active" && node.revocation === "complete";
    if (jwks && node !== undefined) {
      jwks.setCachedNodeStatus(center.url, center.realm, nodeId, { personId: node.personId, active }, nowMs);
    }
    if (!active || node.personId !== principal.personId) {
      throw executionCredentialRejected("scope", {
        dispatchId: principal.dispatchId,
        role: principal.role,
        detail: `Node ${nodeId} ownership moved away from ${principal.personId} (current owner: ${node?.personId ?? "unassigned"}).`,
      });
    }
  }
  return principal;
}

async function enforceActiveNodeOwner(center: ExecutionCenter, principal: RuntimeExecutionPrincipal): Promise<void> {
  if (typeof principal.source !== "object" || principal.source.kind !== "node") return;
  const node = await center.provider.readNode(center.accessToken, principal.source.nodeId);
  if (node?.personId !== principal.personId || node.state !== "active" || node.revocation !== "complete") {
    throw executionCredentialRejected("scope", {
      dispatchId: principal.dispatchId,
      role: principal.role,
      detail: `Node ${principal.source.nodeId} ownership moved away from ${principal.personId} (current owner: ${node?.personId ?? "unassigned"}).`,
    });
  }
}

async function verifyHostSettlementFallback(
  center: ExecutionCenter,
  dispatchId: string,
  fallback: RuntimeExecutionPrincipal,
  nowMs: number,
): Promise<RuntimeExecutionPrincipal> {
  if (fallback.dispatchId !== dispatchId || !isValidExecutionPrincipal(fallback, nowMs)) {
    throw executionCredentialRejected("scope", {
      dispatchId,
      detail: `Host settlement fallback principal for dispatch ${dispatchId} is invalid or mismatched.`,
    });
  }
  if (typeof fallback.source !== "object" || fallback.source.kind !== "node") {
    throw executionCredentialRejected("scope", {
      dispatchId: fallback.dispatchId,
      role: fallback.role,
      detail: `Host settlement fallback for dispatch ${fallback.dispatchId} requires a verified node source.`,
    });
  }
  const revocations = center.runtime?.executionCapabilities.revocations ?? center.runtime?.revocations;
  if (
    revocations &&
    (revocations.isDispatchRevoked(dispatchId, nowMs) ||
      revocations.isPersonRevokedAt(fallback.personId, undefined, nowMs) ||
      revocations.isNodeRevokedAt(fallback.source.nodeId, undefined, nowMs))
  ) {
    throw executionCredentialRejected("revoked", {
      dispatchId: fallback.dispatchId,
      role: fallback.role,
    });
  }
  await enforceActiveNodeOwner(center, fallback);
  return fallback;
}

export async function readRuntimeExecutionPrincipal(
  center: ExecutionCenter,
  dispatchId: string,
  options?: {
    readonly hostSettlement?: boolean;
    readonly hostSettlementFallback?: RuntimeExecutionPrincipal;
    readonly nowMs?: number;
  },
): Promise<RuntimeExecutionPrincipal> {
  const nowMs = options?.nowMs ?? Date.now();
  const localPrincipal = center.runtime?.executionCapabilities.readPrincipal(dispatchId, {
    ...(options?.hostSettlement !== undefined ? { hostSettlement: options.hostSettlement } : {}),
    nowMs,
  });
  if (localPrincipal !== undefined) {
    await enforceActiveNodeOwner(center, localPrincipal);
    return localPrincipal;
  }
  return readLegacyExecutionPrincipal(center, dispatchId, options);
}

/** Rolling-upgrade read fallback for pre-CH3 legacy Keycloak `harness-execution-*` clients. */
async function readLegacyExecutionPrincipal(
  center: ExecutionCenter,
  dispatchId: string,
  options?: {
    readonly hostSettlement?: boolean;
    readonly hostSettlementFallback?: RuntimeExecutionPrincipal;
    readonly nowMs?: number;
  },
): Promise<RuntimeExecutionPrincipal> {
  const nowMs = options?.nowMs ?? Date.now();
  const clientId = `${clientPrefix}${dispatchId}`;
  const clients: unknown = await (
    await center.request(`/clients?clientId=${encodeURIComponent(clientId)}&max=2`)
  ).json();
  if (!Array.isArray(clients) || clients.length > 1) throw executionCredentialRejected("revoked", { dispatchId });
  if (clients.length === 0) {
    if (options?.hostSettlement && options.hostSettlementFallback) {
      return verifyHostSettlementFallback(center, dispatchId, options.hostSettlementFallback, nowMs);
    }
    throw executionCredentialRejected("revoked", { dispatchId });
  }
  const client = clients[0];
  if (client.enabled !== true) {
    let disabledRole: RuntimeExecutionPrincipal["role"] | undefined;
    if (typeof client.attributes?.harness_execution === "string") {
      try {
        const parsed = JSON.parse(client.attributes.harness_execution) as unknown;
        if (isValidExecutionPrincipal(parsed, nowMs)) disabledRole = parsed.role;
        else if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          disabledRole = readStoredExecutionRole(parsed as Record<string, unknown>);
        }
      } catch (parseError) {
        throw executionCredentialRejected("revoked", {
          dispatchId,
          detail: `Client metadata was unreadable (${parseError instanceof Error ? parseError.message : String(parseError)}).`,
        });
      }
    }
    throw executionCredentialRejected("revoked", {
      dispatchId,
      ...(disabledRole ? { role: disabledRole } : {}),
    });
  }
  if (client.clientId !== clientId || typeof client.attributes?.harness_execution !== "string")
    throw executionCredentialRejected("scope", {
      dispatchId,
      detail: `Keycloak client metadata for dispatch ${dispatchId} is missing harness_execution attributes.`,
    });
  const principal: unknown = JSON.parse(client.attributes.harness_execution);
  if (!isValidExecutionPrincipal(principal, nowMs) || `${clientPrefix}${principal.dispatchId}` !== clientId)
    throw executionCredentialRejected("scope", {
      dispatchId,
      detail: `Keycloak client metadata for dispatch ${dispatchId} is invalid or mismatched.`,
    });
  const expiresMs = Date.parse(principal.expiresAt);
  if (!options?.hostSettlement && (!Number.isFinite(expiresMs) || expiresMs <= nowMs))
    throw executionCredentialRejected("expired", {
      expiresAt: principal.expiresAt,
      dispatchId: principal.dispatchId,
      role: principal.role,
    });
  if (typeof principal.source === "object" && principal.source.kind === "node") {
    const node = await center.provider.readNode(center.accessToken, principal.source.nodeId);
    if (node?.personId !== principal.personId)
      throw executionCredentialRejected("scope", {
        dispatchId: principal.dispatchId,
        role: principal.role,
        detail: `Node ${principal.source.nodeId} ownership moved away from ${principal.personId} (current owner: ${node?.personId ?? "unassigned"}).`,
      });
  }
  return principal;
}

function readStoredExecutionRole(
  stored: Record<string, unknown> | null | typeof unreadableExecutionPrincipal,
): RuntimeExecutionPrincipal["role"] | undefined {
  if (stored === null || stored === unreadableExecutionPrincipal) return undefined;
  const role = stored.role;
  return role === "implementation" ||
    role === "coordinator" ||
    role === "reviewer" ||
    role === "read-only" ||
    role === "session"
    ? role
    : undefined;
}

function revocationTombstoneMetadata(
  dispatchId: string,
  nowMs: number,
  role?: RuntimeExecutionPrincipal["role"],
): Record<string, unknown> {
  return {
    dispatchId,
    revoked: true,
    revokedAt: new Date(nowMs).toISOString(),
    ...(role ? { role } : {}),
  };
}

/**
 * Revokes a dispatch credential immediately in the local runtime and persists a disabled
 * `harness-execution-<dispatchId>` tombstone client in Keycloak so explicit revocation survives
 * center restarts and is enforced across replicas during `hostSettlement`.
 */
export async function revokeRuntimeExecutionCredential(
  center: ExecutionCenter,
  dispatchId: string,
  options?: { readonly nowMs?: number },
): Promise<void> {
  const nowMs = options?.nowMs ?? Date.now();
  const localRole = center.runtime?.executionCapabilities.revokeDispatch(dispatchId, nowMs);
  const clientId = `${clientPrefix}${dispatchId}`;
  const readExisting = async (): Promise<ExistingExecutionClient | null> => {
    const clients: unknown = await (
      await center.request(`/clients?clientId=${encodeURIComponent(clientId)}&max=2`)
    ).json();
    if (!Array.isArray(clients) || clients.length > 1) {
      throw new Error(`Keycloak Admin REST /clients returned an invalid lookup for ${clientId}.`);
    }
    return clients.length === 1 ? (clients[0] as ExistingExecutionClient) : null;
  };
  const writeDisabled = async (existing: ExistingExecutionClient): Promise<void> => {
    const existingMeta = storedExecutionPrincipal(existing.attributes);
    if (
      existing.enabled === false &&
      existingMeta !== null &&
      existingMeta !== unreadableExecutionPrincipal &&
      existingMeta.revoked === true
    ) {
      return;
    }
    if (typeof existing.id !== "string" || existing.id.length === 0) {
      throw new Error(`Keycloak client ${clientId} is missing an id.`);
    }
    const existingAttributes =
      typeof existing.attributes === "object" && existing.attributes !== null && !Array.isArray(existing.attributes)
        ? (existing.attributes as Record<string, unknown>)
        : {};
    const role = localRole ?? readStoredExecutionRole(existingMeta);
    await center.request(`/clients/${encodeURIComponent(existing.id)}`, {
      method: "PUT",
      body: JSON.stringify({
        ...existing,
        enabled: false,
        attributes: {
          ...existingAttributes,
          harness_execution: JSON.stringify(revocationTombstoneMetadata(dispatchId, nowMs, role)),
        },
      }),
    });
  };
  const existing = await readExisting();
  if (existing) {
    await writeDisabled(existing);
    return;
  }
  const body = JSON.stringify({
    clientId,
    enabled: false,
    publicClient: false,
    serviceAccountsEnabled: false,
    ...managedClientScopePolicy.defaultValue,
    standardFlowEnabled: false,
    directAccessGrantsEnabled: false,
    attributes: {
      harness_execution: JSON.stringify(revocationTombstoneMetadata(dispatchId, nowMs, localRole)),
    },
  });
  await center.request("/clients", { method: "POST", body });
}

function expiredExecutionClientId(client: ExistingExecutionClient, nowMs: number): string | null {
  if (
    typeof client.id !== "string" ||
    client.id.length === 0 ||
    typeof client.clientId !== "string" ||
    !client.clientId.startsWith(clientPrefix)
  )
    return null;
  const stored = storedExecutionPrincipal(client.attributes);
  if (stored === null || stored === unreadableExecutionPrincipal || stored.revoked === true) return null;
  const expiresMs = typeof stored.expiresAt === "string" ? Date.parse(stored.expiresAt) : Number.NaN;
  return Number.isFinite(expiresMs) && expiresMs <= nowMs ? client.id : null;
}

/**
 * Deletes legacy expired ephemeral `harness-execution-*` clients (and their Keycloak-owned
 * service-account users) in bounded pages. Unexpired, malformed, and non-execution clients are never touched.
 */
export async function pruneExpiredExecutionClients(
  center: ExecutionCleanupCenter,
  options?: PruneExpiredExecutionClientsOptions,
): Promise<PruneExpiredExecutionClientsReceipt> {
  const nowMs = options?.nowMs ?? Date.now(),
    pageSize = Math.max(1, Math.min(maxPrunePageSize, Math.trunc(options?.pageSize ?? defaultPrunePageSize))),
    maxDeletes = options?.maxDeletes === undefined ? undefined : Math.max(0, Math.trunc(options.maxDeletes)),
    maxPages = options?.maxPages === undefined ? undefined : Math.max(0, Math.trunc(options.maxPages)),
    seenIds = new Set<string>();
  let first = 0,
    pages = 0,
    scanned = 0,
    deleted = 0,
    preserved = 0,
    truncated = false;
  for (;;) {
    if ((maxPages !== undefined && pages >= maxPages) || (maxDeletes !== undefined && deleted >= maxDeletes)) {
      truncated = true;
      break;
    }
    const rawPage: unknown = await (
      await center.request(
        `/clients?first=${first}&max=${pageSize}&clientId=${encodeURIComponent(clientPrefix)}&search=true`,
      )
    ).json();
    if (!Array.isArray(rawPage))
      throw new Error("Keycloak Admin REST /clients returned a non-array response during execution client cleanup.");
    pages += 1;
    if (rawPage.length === 0) break;
    const toDelete: string[] = [];
    let keptOnPage = 0;
    for (const entry of rawPage) {
      scanned += 1;
      const client = typeof entry === "object" && entry !== null ? (entry as ExistingExecutionClient) : undefined,
        expiredId = client ? expiredExecutionClientId(client, nowMs) : null;
      if (expiredId !== null && !seenIds.has(expiredId)) {
        seenIds.add(expiredId);
        if (maxDeletes !== undefined && deleted + toDelete.length >= maxDeletes) {
          truncated = true;
          keptOnPage += 1;
          preserved += 1;
        } else {
          toDelete.push(expiredId);
        }
      } else {
        keptOnPage += 1;
        preserved += 1;
      }
    }
    for (let index = 0; index < toDelete.length; index += deleteChunk) {
      const batch = toDelete.slice(index, index + deleteChunk);
      await Promise.all(
        batch.map((id) => center.request(`/clients/${encodeURIComponent(id)}`, { method: "DELETE" }, true)),
      );
    }
    deleted += toDelete.length;
    first += keptOnPage;
    if (rawPage.length < pageSize || truncated) break;
  }
  return { scanned, deleted, preserved, truncated };
}
