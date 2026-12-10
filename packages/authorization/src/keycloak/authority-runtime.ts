import { BoundedTtlCache } from "./bounded-cache.ts";
import { ExecutionCapabilityAuthority } from "./execution-capability-token.ts";
import { LocalJwksVerifier, RevocationEpochTracker } from "./local-jwks-verifier.ts";

const DEFAULT_DIRECTORY_CACHE_MAX = 2_048;
const DEFAULT_RESOURCE_CACHE_MAX = 4_096;
const DEFAULT_DIRECTORY_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_TOKEN_VALIDITY_CACHE_MAX = 4_096;
const DEFAULT_TOKEN_VALIDITY_TTL_MS = 30_000;
const DEFAULT_UMA_DECISION_CACHE_MAX = 4_096;
const DEFAULT_UMA_DECISION_TTL_MS = 30_000;

export interface CachedUserTokenValidity {
  readonly personId: string;
  readonly expiresAt: number;
}

export interface KeycloakAuthorityRuntimeOptions {
  readonly signingSecret?: string;
  readonly jwksTtlMs?: number;
  readonly tokenValidityTtlMs?: number;
  readonly umaDecisionTtlMs?: number;
  readonly maxEntries?: number;
}

/**
 * Instance-scoped authorization runtime state.
 * Owns all bounded caches, JWKS verification, revocation epochs, and local capability token
 * signing with zero module-global static sharing across unrelated service instances.
 */
export class KeycloakAuthorityRuntime {
  readonly revocations: RevocationEpochTracker;
  readonly jwks: LocalJwksVerifier;
  readonly executionCapabilities: ExecutionCapabilityAuthority;
  readonly userIds: BoundedTtlCache<string, string>;
  readonly resourceIds: BoundedTtlCache<string, string>;
  readonly userTokenValidity: BoundedTtlCache<string, CachedUserTokenValidity>;
  readonly umaDecisions: BoundedTtlCache<string, boolean>;
  clientUuid?: string;
  artifactScopes: readonly string[] = [];

  constructor(options: KeycloakAuthorityRuntimeOptions = {}) {
    this.revocations = new RevocationEpochTracker();
    this.jwks = new LocalJwksVerifier({
      revocations: this.revocations,
      ...(options.jwksTtlMs !== undefined ? { jwksTtlMs: options.jwksTtlMs } : {}),
    });
    this.executionCapabilities = new ExecutionCapabilityAuthority({
      revocations: this.revocations,
      ...(options.signingSecret !== undefined ? { signingSecret: options.signingSecret } : {}),
    });
    const maxEntries = options.maxEntries;
    this.userIds = new BoundedTtlCache({
      max: maxEntries ?? DEFAULT_DIRECTORY_CACHE_MAX,
      defaultTtlMs: DEFAULT_DIRECTORY_CACHE_TTL_MS,
    });
    this.resourceIds = new BoundedTtlCache({
      max: maxEntries ?? DEFAULT_RESOURCE_CACHE_MAX,
      defaultTtlMs: DEFAULT_DIRECTORY_CACHE_TTL_MS,
    });
    this.userTokenValidity = new BoundedTtlCache({
      max: maxEntries ?? DEFAULT_TOKEN_VALIDITY_CACHE_MAX,
      defaultTtlMs: options.tokenValidityTtlMs ?? DEFAULT_TOKEN_VALIDITY_TTL_MS,
    });
    this.umaDecisions = new BoundedTtlCache({
      max: maxEntries ?? DEFAULT_UMA_DECISION_CACHE_MAX,
      defaultTtlMs: options.umaDecisionTtlMs ?? DEFAULT_UMA_DECISION_TTL_MS,
    });
  }

  invalidatePolicyCaches(): void {
    this.revocations.bumpPolicyEpoch();
    this.umaDecisions.clear();
  }

  revokeNode(nodeId: string, now = Date.now()): number {
    this.umaDecisions.clear();
    return this.jwks.revokeNode(nodeId, now);
  }

  revokePerson(personId: string, now = Date.now()): number {
    this.userIds.delete(personId);
    this.userTokenValidity.deleteMatching((_key, entry) => entry.personId === personId);
    this.umaDecisions.clear();
    return this.jwks.revokePerson(personId, now);
  }

  clear(): void {
    this.clientUuid = undefined;
    this.jwks.clear();
    this.userIds.clear();
    this.resourceIds.clear();
    this.userTokenValidity.clear();
    this.umaDecisions.clear();
  }
}
