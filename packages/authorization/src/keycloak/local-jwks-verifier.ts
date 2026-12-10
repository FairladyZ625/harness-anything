import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { BoundedTtlCache } from "./bounded-cache.ts";
import { keycloakTlsFailure } from "./keycloak-tls-error.ts";

const ALLOWED_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

const DEFAULT_JWKS_TTL_MS = 5 * 60_000;
const DEFAULT_JWKS_MAX = 32;
const DEFAULT_KID_MISS_COOLDOWN_MS = 5_000;
const DEFAULT_USER_STATUS_TTL_MS = 30_000;
const DEFAULT_USER_STATUS_MAX = 1_024;
const DEFAULT_NODE_STATUS_TTL_MS = 30_000;
const DEFAULT_NODE_STATUS_MAX = 1_024;
const DEFAULT_REVOCATION_WATERMARK_MAX = 4_096;
const DEFAULT_REVOCATION_WATERMARK_TTL_MS = 24 * 60 * 60_000;

function isValidIssuer(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const issuer = new URL(value);
    return (
      (issuer.protocol === "https:" || issuer.protocol === "http:") &&
      !issuer.username &&
      !issuer.password &&
      !issuer.search &&
      !issuer.hash
    );
  } catch {
    return false;
  }
}

export interface CachedUserStatus {
  readonly enabled: boolean;
  readonly isServiceAccount: boolean;
  readonly personId: string | undefined;
}

export interface CachedNodeStatus {
  readonly personId: string;
  readonly active: boolean;
  readonly serviceAccountUserId?: string;
}

interface CachedJwks {
  readonly jwkSet: ReturnType<typeof createLocalJWKSet>;
  readonly issuer: string | string[];
  readonly fetchedAt: number;
}

/**
 * Checks whether a token is a syntactically valid compact JWS with a JSON header naming `alg`.
 * Legacy opaque tokens (e.g. `"request-token"`) and fake `"x.<payload>.x"` tokens return false.
 */
export function isCompactJws(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return false;
  if (!/^[A-Za-z0-9_-]+$/u.test(parts[0]) || !/^[A-Za-z0-9_-]+$/u.test(parts[1]) || !/^[A-Za-z0-9_-]+$/u.test(parts[2]))
    return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as unknown;
    return (
      typeof header === "object" &&
      header !== null &&
      !Array.isArray(header) &&
      typeof (header as { readonly alg?: unknown }).alg === "string" &&
      (header as { readonly alg: string }).alg.length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Instance-scoped revocation epoch & watermark tracker.
 * Closing the stateless JWT revocation window: any node revocation, person removal, dispatch
 * revocation, or policy mutation advances `policyEpoch` and records subject/node watermarks.
 */
export class RevocationEpochTracker {
  #policyEpoch = 1;
  readonly #revokedNodes = new BoundedTtlCache<string, number>({
    max: DEFAULT_REVOCATION_WATERMARK_MAX,
    defaultTtlMs: DEFAULT_REVOCATION_WATERMARK_TTL_MS,
  });
  readonly #revokedPersons = new BoundedTtlCache<string, number>({
    max: DEFAULT_REVOCATION_WATERMARK_MAX,
    defaultTtlMs: DEFAULT_REVOCATION_WATERMARK_TTL_MS,
  });
  readonly #revokedSubjects = new BoundedTtlCache<string, number>({
    max: DEFAULT_REVOCATION_WATERMARK_MAX,
    defaultTtlMs: DEFAULT_REVOCATION_WATERMARK_TTL_MS,
  });
  readonly #revokedDispatches = new BoundedTtlCache<string, number>({
    max: DEFAULT_REVOCATION_WATERMARK_MAX,
    defaultTtlMs: DEFAULT_REVOCATION_WATERMARK_TTL_MS,
  });

  currentPolicyEpoch(): number {
    return this.#policyEpoch;
  }

  bumpPolicyEpoch(): number {
    this.#policyEpoch += 1;
    return this.#policyEpoch;
  }

  revokeNode(nodeId: string, now = Date.now()): number {
    this.#revokedNodes.set(nodeId, now, { now });
    return this.bumpPolicyEpoch();
  }

  revokePerson(personId: string, now = Date.now()): number {
    this.#revokedPersons.set(personId, now, { now });
    return this.bumpPolicyEpoch();
  }

  revokeSubject(subject: string, now = Date.now()): number {
    this.#revokedSubjects.set(subject, now, { now });
    return this.bumpPolicyEpoch();
  }

  revokeDispatch(dispatchId: string, now = Date.now()): number {
    this.#revokedDispatches.set(dispatchId, now, { now });
    return this.bumpPolicyEpoch();
  }

  isDispatchRevoked(dispatchId: string, now = Date.now()): boolean {
    return this.#revokedDispatches.get(dispatchId, now) !== undefined;
  }

  isNodeRevokedAt(nodeId: string, issuedAtMs: number | undefined, now = Date.now()): boolean {
    const revokedAt = this.#revokedNodes.get(nodeId, now);
    if (revokedAt === undefined) return false;
    return issuedAtMs === undefined || issuedAtMs <= revokedAt;
  }

  isPersonRevokedAt(personId: string, issuedAtMs: number | undefined, now = Date.now()): boolean {
    const revokedAt = this.#revokedPersons.get(personId, now);
    if (revokedAt === undefined) return false;
    return issuedAtMs === undefined || issuedAtMs <= revokedAt;
  }

  isSubjectRevokedAt(subject: string, issuedAtMs: number | undefined, now = Date.now()): boolean {
    const revokedAt = this.#revokedSubjects.get(subject, now);
    if (revokedAt === undefined) return false;
    return issuedAtMs === undefined || issuedAtMs <= revokedAt;
  }

  isPolicyEpochStale(tokenPolicyEpoch: number): boolean {
    return tokenPolicyEpoch < this.#policyEpoch;
  }

  clear(): void {
    this.#revokedNodes.clear();
    this.#revokedPersons.clear();
    this.#revokedSubjects.clear();
    this.#revokedDispatches.clear();
  }
}

export interface LocalJwksVerifierOptions {
  readonly jwksTtlMs?: number;
  readonly jwksMax?: number;
  readonly kidMissCooldownMs?: number;
  readonly userStatusTtlMs?: number;
  readonly userStatusMax?: number;
  readonly nodeStatusTtlMs?: number;
  readonly nodeStatusMax?: number;
  readonly revocations?: RevocationEpochTracker;
}

export interface VerifyJwtInput {
  readonly token: string;
  readonly url: string;
  readonly issuer: string;
  readonly realm: string;
  readonly audience: string;
  readonly fetch: typeof globalThis.fetch;
  readonly now: number;
}

/**
 * Lock-free local JWKS verifier backed by `jose` + instance-scoped bounded caches.
 * Coalesces concurrent JWKS fetches without acquiring any global write lock.
 */
export class LocalJwksVerifier {
  readonly #jwksCache: BoundedTtlCache<string, CachedJwks>;
  readonly #userStatusCache: BoundedTtlCache<string, CachedUserStatus>;
  readonly #nodeStatusCache: BoundedTtlCache<string, CachedNodeStatus>;
  readonly #inFlightJwks = new Map<string, Promise<CachedJwks>>();
  readonly #lastForcedRefresh = new Map<string, number>();
  readonly #kidMissCooldownMs: number;
  readonly revocations: RevocationEpochTracker;

  constructor(options: LocalJwksVerifierOptions = {}) {
    this.#jwksCache = new BoundedTtlCache({
      max: options.jwksMax ?? DEFAULT_JWKS_MAX,
      defaultTtlMs: options.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS,
    });
    this.#userStatusCache = new BoundedTtlCache({
      max: options.userStatusMax ?? DEFAULT_USER_STATUS_MAX,
      defaultTtlMs: options.userStatusTtlMs ?? DEFAULT_USER_STATUS_TTL_MS,
    });
    this.#nodeStatusCache = new BoundedTtlCache({
      max: options.nodeStatusMax ?? DEFAULT_NODE_STATUS_MAX,
      defaultTtlMs: options.nodeStatusTtlMs ?? DEFAULT_NODE_STATUS_TTL_MS,
    });
    this.#kidMissCooldownMs = options.kidMissCooldownMs ?? DEFAULT_KID_MISS_COOLDOWN_MS;
    this.revocations = options.revocations ?? new RevocationEpochTracker();
  }

  /**
   * Verifies a compact JWS locally against cached JWKS.
   * Throws a typed rejection if signature, issuer, audience, or expiry fails (never falls back).
   */
  async verifyJwt(input: VerifyJwtInput): Promise<JWTPayload> {
    const jwksKey = `${input.url.replace(/\/$/u, "")}\0${input.realm}`;
    const realmUrl = `${input.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(input.realm)}`;
    const certsUrl = `${realmUrl}/protocol/openid-connect/certs`;
    const discoveryUrl = `${realmUrl}/.well-known/openid-configuration`;
    let cached = this.#jwksCache.get(jwksKey, input.now);
    if (!cached) {
      cached = await this.#loadJwks(jwksKey, discoveryUrl, certsUrl, input.issuer, input.fetch, input.now);
    }
    try {
      const verified = await jwtVerify(input.token, cached.jwkSet, {
        issuer: cached.issuer,
        audience: input.audience,
        algorithms: [...ALLOWED_JWT_ALGORITHMS],
        currentDate: new Date(input.now),
      });
      return verified.payload;
    } catch (error) {
      if (error instanceof joseErrors.JWKSNoMatchingKey) {
        const lastForced = this.#lastForcedRefresh.get(jwksKey) ?? 0;
        if (input.now - lastForced >= this.#kidMissCooldownMs) {
          this.#lastForcedRefresh.set(jwksKey, input.now);
          this.#jwksCache.delete(jwksKey);
          const refreshed = await this.#loadJwks(jwksKey, discoveryUrl, certsUrl, input.issuer, input.fetch, input.now);
          const verified = await jwtVerify(input.token, refreshed.jwkSet, {
            issuer: refreshed.issuer,
            audience: input.audience,
            algorithms: [...ALLOWED_JWT_ALGORITHMS],
            currentDate: new Date(input.now),
          });
          return verified.payload;
        }
      }
      throw error;
    }
  }

  getCachedUserStatus(url: string, realm: string, subject: string, now = Date.now()): CachedUserStatus | undefined {
    return this.#userStatusCache.get(`${url.replace(/\/$/u, "")}\0${realm}\0${subject}`, now);
  }

  setCachedUserStatus(url: string, realm: string, subject: string, status: CachedUserStatus, now = Date.now()): void {
    this.#userStatusCache.set(`${url.replace(/\/$/u, "")}\0${realm}\0${subject}`, status, { now });
  }

  getCachedNodeStatus(url: string, realm: string, nodeId: string, now = Date.now()): CachedNodeStatus | undefined {
    return this.#nodeStatusCache.get(`${url.replace(/\/$/u, "")}\0${realm}\0${nodeId}`, now);
  }

  setCachedNodeStatus(url: string, realm: string, nodeId: string, status: CachedNodeStatus, now = Date.now()): void {
    this.#nodeStatusCache.set(`${url.replace(/\/$/u, "")}\0${realm}\0${nodeId}`, status, { now });
  }

  revokeNode(nodeId: string, now = Date.now()): number {
    this.#nodeStatusCache.deleteMatching((key) => key.endsWith(`\0${nodeId}`));
    return this.revocations.revokeNode(nodeId, now);
  }

  revokePerson(personId: string, now = Date.now()): number {
    this.#userStatusCache.deleteMatching((_key, value) => value.personId === personId);
    this.#nodeStatusCache.deleteMatching((_key, value) => value.personId === personId);
    return this.revocations.revokePerson(personId, now);
  }

  revokeSubject(subject: string, now = Date.now()): number {
    this.#userStatusCache.deleteMatching((key) => key.endsWith(`\0${subject}`));
    return this.revocations.revokeSubject(subject, now);
  }

  evictNode(nodeId: string): void {
    this.#nodeStatusCache.deleteMatching((key) => key.endsWith(`\0${nodeId}`));
  }

  clear(): void {
    this.#jwksCache.clear();
    this.#userStatusCache.clear();
    this.#nodeStatusCache.clear();
    this.#lastForcedRefresh.clear();
  }

  #loadJwks(
    jwksKey: string,
    discoveryUrl: string,
    certsUrl: string,
    fallbackIssuer: string,
    fetchPort: typeof globalThis.fetch,
    now: number,
  ): Promise<CachedJwks> {
    const existing = this.#inFlightJwks.get(jwksKey);
    if (existing) return existing;
    const promise = (async () => {
      let issuer: string | string[] = fallbackIssuer;
      try {
        const discovery = await fetchPort(discoveryUrl, { method: "GET", redirect: "error" });
        if (discovery.ok) {
          const metadata = (await discovery.json()) as unknown;
          const discoveredIssuer =
            typeof metadata === "object" && metadata !== null
              ? (metadata as { readonly issuer?: unknown }).issuer
              : undefined;
          if (!isValidIssuer(discoveredIssuer)) {
            throw Object.assign(new Error("Keycloak discovery returned an invalid issuer."), {
              code: "keycloak_discovery_invalid",
            });
          }
          issuer = discoveredIssuer === fallbackIssuer ? discoveredIssuer : [discoveredIssuer, fallbackIssuer];
        }
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "keycloak_discovery_invalid") throw error;
        throw (
          keycloakTlsFailure(error) ??
          Object.assign(new Error("Keycloak discovery endpoint could not be reached.", { cause: error }), {
            code: "daemon_error",
          })
        );
      }
      let response: Response;
      try {
        response = await fetchPort(certsUrl, { method: "GET", redirect: "error" });
      } catch (cause) {
        throw (
          keycloakTlsFailure(cause) ??
          Object.assign(new Error("Keycloak JWKS endpoint could not be reached.", { cause }), {
            code: "daemon_error",
          })
        );
      }
      if (!response.ok) {
        throw Object.assign(new Error(`Keycloak JWKS endpoint returned HTTP ${response.status}.`), {
          code: "keycloak_jwks_unavailable",
          status: response.status,
        });
      }
      const jwks = (await response.json()) as unknown;
      if (typeof jwks !== "object" || jwks === null || !Array.isArray((jwks as { readonly keys?: unknown }).keys)) {
        throw Object.assign(new Error("Keycloak JWKS endpoint returned an invalid key set."), {
          code: "keycloak_jwks_invalid",
        });
      }
      const cached: CachedJwks = {
        jwkSet: createLocalJWKSet(jwks as JSONWebKeySet),
        issuer,
        fetchedAt: now,
      };
      this.#jwksCache.set(jwksKey, cached, { now });
      return cached;
    })();
    this.#inFlightJwks.set(jwksKey, promise);
    void promise.finally(() => {
      if (this.#inFlightJwks.get(jwksKey) === promise) this.#inFlightJwks.delete(jwksKey);
    });
    return promise;
  }
}
