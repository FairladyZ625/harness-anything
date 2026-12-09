import { AsyncLocalStorage } from "node:async_hooks";
import { KeycloakAuthorityRuntime } from "./authority-runtime.ts";
import { tokenDigest } from "./bounded-cache.ts";
import { KeycloakPolicyAdapter, type KeycloakPolicyAdapterConfig } from "./keycloak-policy-adapter.ts";
import { isCompactJws } from "./local-jwks-verifier.ts";

export type CloudQueryAuthorizationOutcome =
  | { readonly outcome: "allowed"; readonly personId: string }
  | { readonly outcome: "unauthenticated" }
  | { readonly outcome: "denied" }
  | { readonly outcome: "unavailable" };

export interface KeycloakCloudQueryAuthorizer {
  readonly authorizeRepositoryRead: (input: {
    readonly token: string;
    readonly repoId: string;
    readonly signal: AbortSignal;
  }) => Promise<CloudQueryAuthorizationOutcome>;
  readonly invalidateCaches?: () => void;
}

export interface KeycloakCloudQueryAuthorizerOptions {
  readonly cacheTtlMs?: number;
  readonly maxCacheEntries?: number;
  readonly now?: () => number;
}

class IdentityAuthorityUnavailableError extends Error {
  readonly code = "identity_unavailable";

  constructor(cause: unknown) {
    super("Identity authority unavailable.", { cause });
  }
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_CACHE_ENTRIES = 4_096;

/**
 * Provider-owned Keycloak OIDC + UMA authorizer for stateless cloud read hosts.
 * Owns one instance-scoped runtime (JWKS + bounded identity & UMA caches) and propagates
 * per-request AbortSignals via AsyncLocalStorage without recreating closures or adapters.
 */
export function createKeycloakCloudQueryAuthorizer(
  config: KeycloakPolicyAdapterConfig,
  fetchPort: typeof globalThis.fetch = globalThis.fetch,
  options: KeycloakCloudQueryAuthorizerOptions = {},
): KeycloakCloudQueryAuthorizer {
  const authority = new URL(config.url);
  if (authority.protocol !== "https:" || authority.username || authority.password || authority.search || authority.hash)
    throw new TypeError("Cloud queries require a configured HTTPS identity authority.");
  const baseUrl = authority.href.replace(/\/$/u, "");
  const realmPath = `/realms/${encodeURIComponent(config.realm)}`;
  const issuer = `${baseUrl}${realmPath}`;
  const userinfoUrl = `${issuer}/protocol/openid-connect/userinfo`;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const nowFn = options.now ?? Date.now;

  const requestSignal = new AsyncLocalStorage<AbortSignal>();
  const fetchAuthority: typeof globalThis.fetch = (url, init) => {
    const activeSignal = requestSignal.getStore();
    const signal =
      activeSignal && init?.signal ? AbortSignal.any([activeSignal, init.signal]) : (activeSignal ?? init?.signal);
    return fetchPort(url, { ...init, ...(signal ? { signal } : {}), redirect: "error" });
  };
  const runtime = new KeycloakAuthorityRuntime({
    tokenValidityTtlMs: cacheTtlMs,
    umaDecisionTtlMs: cacheTtlMs,
    maxEntries,
  });
  const adapter = new KeycloakPolicyAdapter(config, fetchAuthority, undefined, runtime);

  async function resolveIdentity(
    token: string,
    digest: string,
    now: number,
  ): Promise<
    | { readonly kind: "ok"; readonly personId: string; readonly expiresAt: number }
    | { readonly kind: "unauthenticated" }
    | { readonly kind: "unavailable" }
  > {
    const cached = runtime.userTokenValidity.get(digest, now);
    if (cached !== undefined && cached.expiresAt > now) {
      return { kind: "ok", personId: cached.personId, expiresAt: cached.expiresAt };
    }
    if (isCompactJws(token)) {
      try {
        const claims = await runtime.jwks.verifyJwt({
          token,
          url: baseUrl,
          issuer,
          realm: config.realm,
          audience: config.resourceServerClientId,
          fetch: fetchAuthority,
          now,
        });
        const personId = claims.harness_person_id;
        const expiresAt = typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1_000 : 0;
        const iatMs = typeof claims.iat === "number" ? claims.iat * 1_000 : undefined;
        if (
          typeof personId !== "string" ||
          !personId ||
          personId.includes("/") ||
          expiresAt <= now ||
          runtime.revocations.isPersonRevokedAt(personId, iatMs, now) ||
          (typeof claims.sub === "string" && runtime.revocations.isSubjectRevokedAt(claims.sub, iatMs, now))
        ) {
          return { kind: "unauthenticated" };
        }
        runtime.userTokenValidity.set(digest, { personId, expiresAt }, { expiresAt, ttlMs: cacheTtlMs, now });
        return { kind: "ok", personId, expiresAt };
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (code === "daemon_error" || code === "keycloak_jwks_unavailable" || code === "keycloak_jwks_invalid")
          return { kind: "unavailable" };
        return { kind: "unauthenticated" };
      }
    }
    const identity = await fetchAuthority(userinfoUrl, { headers: { authorization: `Bearer ${token}` } });
    if (identity.status === 401 || identity.status === 403) return { kind: "unauthenticated" };
    if (!identity.ok) return { kind: "unavailable" };
    const { harness_person_id: personId } = (await identity.json()) as { readonly harness_person_id?: unknown };
    if (typeof personId !== "string" || !personId || personId.includes("/")) return { kind: "unauthenticated" };
    const expiresAt = now + cacheTtlMs;
    runtime.userTokenValidity.set(digest, { personId, expiresAt }, { expiresAt, ttlMs: cacheTtlMs, now });
    return { kind: "ok", personId, expiresAt };
  }

  return {
    invalidateCaches() {
      runtime.invalidatePolicyCaches();
      runtime.userTokenValidity.clear();
    },
    async authorizeRepositoryRead({ token, repoId, signal }) {
      return requestSignal.run(signal, async () => {
        const now = nowFn();
        const digest = tokenDigest(token);
        const identity = await resolveIdentity(token, digest, now);
        if (identity.kind !== "ok") return { outcome: identity.kind };
        const policyEpoch = runtime.revocations.currentPolicyEpoch();
        const decisionKey = `${digest}\0${identity.personId}\0repository-read\0${repoId}\0${policyEpoch}`;
        const cachedDecision = runtime.umaDecisions.get(decisionKey, now);
        if (cachedDecision !== undefined) {
          return cachedDecision ? { outcome: "allowed", personId: identity.personId } : { outcome: "denied" };
        }
        try {
          const decision = await adapter.authorize({
            userAccessToken: token,
            action: "repository-read",
            resource: { kind: "repository", repoId },
          });
          const allowed = decision.outcome === "allowed";
          runtime.umaDecisions.set(decisionKey, allowed, {
            expiresAt: identity.expiresAt,
            ttlMs: cacheTtlMs,
            now,
          });
          return allowed ? { outcome: "allowed", personId: identity.personId } : { outcome: "denied" };
        } catch (error) {
          const code = error instanceof Error && "code" in error ? error.code : undefined;
          if (code === "keycloak_admin_rejected" || code === "daemon_error")
            throw new IdentityAuthorityUnavailableError(error);
          throw error;
        }
      });
    },
  };
}
