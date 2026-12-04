import { randomBytes } from "node:crypto";
import { managedClientScopePolicy } from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import { stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  executionCredentialRejected,
  runtimeExecutionLifetimeMs,
} from "@harness-anything/kernel/internal/ports/runtime-execution-credential.ts";
import type {
  AuthorizationProvider,
  PruneExpiredExecutionClientsOptions,
  PruneExpiredExecutionClientsReceipt,
  RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";

interface ExecutionCenter {
  readonly url: string;
  readonly realm: string;
  readonly accessToken: string;
  readonly provider: Pick<AuthorizationProvider, "readNode">;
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

/** Explicit failure values: a failed read is never projected as a successful issuance. */
const unreadableExecutionClient = Symbol("unreadable-execution-client"),
  unreadableExecutionPrincipal = Symbol("unreadable-execution-principal"),
  unreadableExecutionSecret = Symbol("unreadable-execution-secret");

/** The durable identity a stored principal must share with the issuance a retry asks for. */
const executionIdentityKeys = [
  "personId",
  "repoId",
  "runtimeSessionId",
  "dispatchId",
  "taskId",
  "executionId",
  "role",
  "surfaces",
  "source",
  "reviewDecisionId",
  "reviewTaskId",
] as const;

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

/** An existing client is only this execution's credential while it is enabled and its principal is live. */
function sameLiveExecution(stored: Record<string, unknown>, principal: RuntimeExecutionPrincipal): boolean {
  const expiresAt = typeof stored.expiresAt === "string" ? Date.parse(stored.expiresAt) : Number.NaN;
  return (
    Number.isFinite(expiresAt) &&
    expiresAt > Date.now() &&
    executionIdentityKeys.every(
      (key) => stableStringify(stored[key]) === stableStringify((principal as unknown as Record<string, unknown>)[key]),
    )
  );
}

/** The Admin REST create is idempotent per dispatch: an existing client is the same issuance. */
function executionClientExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { readonly status?: unknown }).status === 409;
}

/** Returns the Admin REST conflict when this dispatch's client already exists, and null when created. */
async function createExecutionClient(center: ExecutionCenter, body: Readonly<Record<string, unknown>>) {
  try {
    await center.request("/clients", { method: "POST", body: JSON.stringify(body) });
    return null;
  } catch (error) {
    if (executionClientExists(error)) return error;
    throw error;
  }
}

async function findExecutionClient(
  center: ExecutionCenter,
  clientId: string,
): Promise<ExistingExecutionClient | null | typeof unreadableExecutionClient> {
  try {
    const clients: unknown = await (
      await center.request(`/clients?clientId=${encodeURIComponent(clientId)}&max=2`)
    ).json();
    return Array.isArray(clients) && clients.length === 1 ? (clients[0] as ExistingExecutionClient) : null;
  } catch {
    return unreadableExecutionClient;
  }
}

async function readExecutionClientSecret(
  center: ExecutionCenter,
  clientId: string,
): Promise<string | null | typeof unreadableExecutionSecret> {
  try {
    const secret = (
      (await (await center.request(`/clients/${encodeURIComponent(clientId)}/client-secret`)).json()) as {
        readonly value?: unknown;
      }
    ).value;
    return typeof secret === "string" && secret.length > 0 ? secret : null;
  } catch {
    return unreadableExecutionSecret;
  }
}

/** A retry must hand out the credential the existing client already holds, not the unapplied secret. */
async function existingExecutionCredential(
  center: ExecutionCenter,
  principal: RuntimeExecutionPrincipal,
  conflict: unknown,
): Promise<string> {
  const clientId = `${clientPrefix}${principal.dispatchId}`,
    client = await findExecutionClient(center, clientId);
  // A stale or differently attributed client is not this execution's credential: fail with the
  // Admin REST conflict instead of reporting an issuance that cannot authenticate as this run.
  if (
    client === null ||
    client === unreadableExecutionClient ||
    typeof client.id !== "string" ||
    client.id.length === 0 ||
    client.clientId !== clientId ||
    client.enabled !== true
  )
    throw conflict;
  const stored = storedExecutionPrincipal(client.attributes);
  if (stored === null || stored === unreadableExecutionPrincipal || !sameLiveExecution(stored, principal))
    throw conflict;
  const secret = await readExecutionClientSecret(center, client.id);
  if (secret === null || secret === unreadableExecutionSecret) throw conflict;
  return `${clientId}:${secret}`;
}

/** The center creates a role-less service account; no person's or center's token leaves the daemon. */
export async function issueRuntimeExecutionCredential(
  center: ExecutionCenter,
  principal: RuntimeExecutionPrincipal,
): Promise<string> {
  const clientId = `${clientPrefix}${principal.dispatchId}`,
    secret = randomBytes(32).toString("base64url"),
    conflict = await createExecutionClient(center, {
      clientId,
      secret,
      enabled: true,
      publicClient: false,
      serviceAccountsEnabled: true,
      standardFlowEnabled: false,
      directAccessGrantsEnabled: false,
      fullScopeAllowed: managedClientScopePolicy.defaultValue.fullScopeAllowed,
      defaultClientScopes: [],
      optionalClientScopes: [],
      attributes: { harness_execution: JSON.stringify(principal) },
    });
  if (conflict !== null) return existingExecutionCredential(center, principal, conflict);
  return `${clientId}:${secret}`;
}

/** Authenticate anew on every request. Never accept metadata from the worker or cache a grant. */
export async function authenticateRuntimeExecutionCredential(
  center: ExecutionCenter,
  credential: string,
  fetchPort: typeof fetch = fetch,
): Promise<RuntimeExecutionPrincipal> {
  const match = /^(harness-execution-[A-Za-z0-9._-]+):([A-Za-z0-9_-]{43})$/u.exec(credential);
  if (!match) throw executionCredentialRejected("authentication");
  const principal = await readRuntimeExecutionPrincipal(center, match[1]!.slice(clientPrefix.length));
  const response = await fetchPort(
    `${center.url}/realms/${encodeURIComponent(center.realm)}/protocol/openid-connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: match[1]!, client_secret: match[2]! }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok)
    throw executionCredentialRejected("authentication", {
      dispatchId: principal.dispatchId,
      role: principal.role,
      detail: `Keycloak client_credentials exchange returned HTTP ${response.status}; ask the owner/operator to check identity health or issue a new dispatch.`,
    });
  // The token proves client authentication; scope comes from the authoritative client above.
  await response.arrayBuffer();
  return principal;
}

export async function readRuntimeExecutionPrincipal(
  center: ExecutionCenter,
  dispatchId: string,
  options?: { readonly hostSettlement?: boolean },
): Promise<RuntimeExecutionPrincipal> {
  const clientId = `${clientPrefix}${dispatchId}`;
  const clients: unknown = await (
    await center.request(`/clients?clientId=${encodeURIComponent(clientId)}&max=2`)
  ).json();
  if (!Array.isArray(clients) || clients.length !== 1) throw executionCredentialRejected("revoked", { dispatchId });
  const client = clients[0];
  if (client.enabled !== true) {
    let disabledRole: RuntimeExecutionPrincipal["role"] | undefined;
    if (typeof client.attributes?.harness_execution === "string") {
      try {
        const parsed = JSON.parse(client.attributes.harness_execution) as unknown;
        if (validPrincipal(parsed)) disabledRole = parsed.role;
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
  if (!validPrincipal(principal) || `${clientPrefix}${principal.dispatchId}` !== clientId)
    throw executionCredentialRejected("scope", {
      dispatchId,
      detail: `Keycloak client metadata for dispatch ${dispatchId} is invalid or mismatched.`,
    });
  const expiresMs = Date.parse(principal.expiresAt);
  if (!options?.hostSettlement && (!Number.isFinite(expiresMs) || expiresMs <= Date.now()))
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

function validPrincipal(value: unknown): value is RuntimeExecutionPrincipal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const source = p.source;
  if (
    source !== "local" &&
    (!source ||
      typeof source !== "object" ||
      Array.isArray(source) ||
      !("kind" in source) ||
      source.kind !== "node" ||
      !("nodeId" in source) ||
      typeof source.nodeId !== "string" ||
      !source.nodeId)
  )
    return false;
  return (
    ["personId", "repoId", "runtimeSessionId", "dispatchId"].every(
      (key) => typeof p[key] === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(p[key]),
    ) &&
    (p.role === "implementation" ||
      p.role === "coordinator" ||
      p.role === "reviewer" ||
      p.role === "read-only" ||
      p.role === "session") &&
    (p.role === "read-only" || p.role === "session"
      ? p.taskId === null && p.executionId === null
      : p.role === "reviewer" && p.taskId === null && p.executionId === null
        ? typeof p.reviewDecisionId === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(p.reviewDecisionId) &&
          p.reviewTaskId === undefined
        : typeof p.taskId === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(p.taskId) &&
          typeof p.executionId === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(p.executionId)) &&
    (p.reviewDecisionId === undefined ||
      (typeof p.reviewDecisionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(p.reviewDecisionId))) &&
    (p.reviewTaskId === undefined || typeof p.reviewTaskId === "string") &&
    (p.surfaces === undefined ||
      (Array.isArray(p.surfaces) && p.surfaces.every((surface) => typeof surface === "string"))) &&
    typeof p.expiresAt === "string" &&
    Date.parse(p.expiresAt) <= Date.now() + runtimeExecutionLifetimeMs
  );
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
  if (stored === null || stored === unreadableExecutionPrincipal) return null;
  const expiresMs = typeof stored.expiresAt === "string" ? Date.parse(stored.expiresAt) : Number.NaN;
  return Number.isFinite(expiresMs) && expiresMs <= nowMs ? client.id : null;
}

/**
 * Deletes expired ephemeral `harness-execution-*` clients (and their Keycloak-owned service-account
 * users) in bounded pages. Unexpired, malformed, and non-execution clients are never touched.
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
