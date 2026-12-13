import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  executionCredentialRejected,
  runtimeExecutionLifetimeMs,
} from "@harness-anything/kernel/internal/ports/runtime-execution-credential.ts";
import type { RuntimeExecutionPrincipal } from "@harness-anything/kernel";
import { BoundedTtlCache, tokenDigest } from "./bounded-cache.ts";
import { RevocationEpochTracker } from "./local-jwks-verifier.ts";

const CAPABILITY_TOKEN_TYPE = "ha-exec-cap+jwt";
const CAPABILITY_CLIENT_PREFIX = "harness-execution-";
const DEFAULT_MAX_DISPATCHES = 4_096;
/** ASN.1 PKCS#8 DER prefix for a 32-byte raw Ed25519 private key seed. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface ExecutionCapabilityClaims {
  readonly tenantId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly taskId: string | null;
  readonly executionId: string | null;
  readonly nodeId: string | null;
  readonly claimFence: string | null;
  readonly writerEpoch: number | null;
  readonly policyEpoch: number;
  readonly actionScopes: readonly string[];
  readonly aud: string;
  readonly exp: number;
}

export interface ExecutionFenceSnapshot {
  readonly claimFence?: string | null;
  readonly writerEpoch?: number | null;
  readonly policyEpoch?: number;
}

interface IssuedDispatchEntry {
  readonly principal: RuntimeExecutionPrincipal;
  readonly credential: string;
  readonly tokenDigest: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly policyEpoch: number;
  revoked: boolean;
}

const dispatchIdentityKeys = [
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
  "claimFence",
  "writerEpoch",
] as const;

function sameDispatchIdentity(left: RuntimeExecutionPrincipal, right: RuntimeExecutionPrincipal): boolean {
  const a = left as unknown as Record<string, unknown>;
  const b = right as unknown as Record<string, unknown>;
  return dispatchIdentityKeys.every((key) => stableStringify(a[key]) === stableStringify(b[key]));
}

export interface ExecutionCapabilityAuthorityOptions {
  readonly signingSecret?: string;
  readonly maxDispatches?: number;
  readonly revocations?: RevocationEpochTracker;
}

function deriveEd25519KeyPair(signingSecret?: string): {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly kid: string;
} {
  if (signingSecret && signingSecret.length > 0) {
    const seed = Buffer.from(
      hkdfSync("sha256", signingSecret, "harness-execution-capability-v1", "ed25519-signing-key", 32),
    );
    const privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = createPublicKey(privateKey);
    const kid = createHash("sha256")
      .update(publicKey.export({ type: "spki", format: "der" }))
      .digest("base64url")
      .slice(0, 16);
    return { privateKey, publicKey, kid };
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const kid = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("base64url")
    .slice(0, 16);
  return { privateKey, publicKey, kid };
}

export function defaultActionScopesForRole(role: RuntimeExecutionPrincipal["role"]): readonly string[] {
  switch (role) {
    case "implementation":
      return Object.freeze(["repo-read", "task-write", "doc-submit", "task-submit", "task-push"]);
    case "coordinator":
      return Object.freeze(["repo-read", "task-coordinate", "doc-submit", "runtime-spawn"]);
    case "reviewer":
      return Object.freeze(["repo-read", "task-review", "decision-review"]);
    case "read-only":
      return Object.freeze(["ledger-read-only"]);
    case "session":
      return Object.freeze(["repo-read", "repo-write"]);
  }
}

export function isValidExecutionPrincipal(value: unknown, nowMs = Date.now()): value is RuntimeExecutionPrincipal {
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
  const expiresMs = typeof p.expiresAt === "string" ? Date.parse(p.expiresAt) : Number.NaN;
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
    (p.tenantId === undefined || (typeof p.tenantId === "string" && p.tenantId.length > 0)) &&
    (p.projectId === undefined || (typeof p.projectId === "string" && p.projectId.length > 0)) &&
    (p.claimFence === undefined || p.claimFence === null || typeof p.claimFence === "string") &&
    (p.writerEpoch === undefined ||
      p.writerEpoch === null ||
      (typeof p.writerEpoch === "number" && Number.isSafeInteger(p.writerEpoch) && p.writerEpoch >= 0)) &&
    (p.policyEpoch === undefined ||
      (typeof p.policyEpoch === "number" && Number.isSafeInteger(p.policyEpoch) && p.policyEpoch >= 0)) &&
    (p.actionScopes === undefined ||
      (Array.isArray(p.actionScopes) && p.actionScopes.every((scope) => typeof scope === "string"))) &&
    Number.isFinite(expiresMs) &&
    expiresMs <= nowMs + runtimeExecutionLifetimeMs + 60_000
  );
}

/**
 * Extracts the compact JWS portion of a signed execution capability token.
 * Accepts either `harness-execution-<dispatchId>:<compactJws>` or a bare compact JWS.
 */
export function parseCapabilityToken(credential: string): {
  readonly dispatchIdHint?: string;
  readonly jwt: string;
} | null {
  const prefixed = /^harness-execution-([A-Za-z0-9._-]+):([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u.exec(
    credential,
  );
  if (prefixed) return { dispatchIdHint: prefixed[1]!, jwt: prefixed[2]! };
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(credential)) return { jwt: credential };
  return null;
}

/**
 * Verifies a capability token's active write fences (`claimFence`, `writerEpoch`, `policyEpoch`)
 * against the current repository/authority state.
 */
export function assertCapabilityFenceMatches(
  principal: Pick<RuntimeExecutionPrincipal, "dispatchId" | "role" | "claimFence" | "writerEpoch" | "policyEpoch">,
  current: ExecutionFenceSnapshot,
): void {
  if (
    principal.claimFence !== undefined &&
    principal.claimFence !== null &&
    current.claimFence !== undefined &&
    current.claimFence !== principal.claimFence
  ) {
    throw executionCredentialRejected("fence-mismatch", {
      dispatchId: principal.dispatchId,
      role: principal.role,
      detail: `Token claimFence ${principal.claimFence} does not match active lease fence ${String(current.claimFence)}.`,
    });
  }
  if (
    principal.writerEpoch !== undefined &&
    principal.writerEpoch !== null &&
    current.writerEpoch !== undefined &&
    current.writerEpoch !== principal.writerEpoch
  ) {
    throw executionCredentialRejected("fence-mismatch", {
      dispatchId: principal.dispatchId,
      role: principal.role,
      detail: `Token writerEpoch ${principal.writerEpoch} does not match active writer epoch ${String(current.writerEpoch)}.`,
    });
  }
  if (
    principal.policyEpoch !== undefined &&
    current.policyEpoch !== undefined &&
    principal.policyEpoch < current.policyEpoch
  ) {
    throw executionCredentialRejected("revoked", {
      dispatchId: principal.dispatchId,
      role: principal.role,
      detail: `Token policyEpoch ${principal.policyEpoch} is behind active revocation epoch ${current.policyEpoch}.`,
    });
  }
}

/**
 * Instance-scoped local Ed25519 Capability Token authority for worker dispatches.
 * Replaces per-dispatch Keycloak OAuth2 Client creation and per-RPC `client_credentials` token minting.
 */
export class ExecutionCapabilityAuthority {
  readonly #privateKey: KeyObject;
  readonly #publicKey: KeyObject;
  readonly #kid: string;
  readonly #dispatches: BoundedTtlCache<string, IssuedDispatchEntry>;
  readonly revocations: RevocationEpochTracker;

  constructor(options: ExecutionCapabilityAuthorityOptions = {}) {
    const keys = deriveEd25519KeyPair(options.signingSecret);
    this.#privateKey = keys.privateKey;
    this.#publicKey = keys.publicKey;
    this.#kid = keys.kid;
    this.revocations = options.revocations ?? new RevocationEpochTracker();
    this.#dispatches = new BoundedTtlCache({
      max: options.maxDispatches ?? DEFAULT_MAX_DISPATCHES,
      defaultTtlMs: runtimeExecutionLifetimeMs * 2,
    });
  }

  async issue(input: {
    readonly issuer: string;
    readonly audience: string;
    readonly principal: RuntimeExecutionPrincipal;
    readonly nowMs?: number;
  }): Promise<string> {
    const nowMs = input.nowMs ?? Date.now();
    const { principal } = input;
    const expiresAtMs = Date.parse(principal.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      throw executionCredentialRejected("scope", {
        dispatchId: principal.dispatchId,
        role: principal.role,
        detail: "Execution principal expiresAt is invalid.",
      });
    }
    const policyEpoch = principal.policyEpoch ?? this.revocations.currentPolicyEpoch();
    const existing = this.#dispatches.get(principal.dispatchId, nowMs);
    if (
      existing !== undefined &&
      !existing.revoked &&
      !this.revocations.isDispatchRevoked(principal.dispatchId, nowMs) &&
      !this.revocations.isPolicyEpochStale(existing.policyEpoch) &&
      existing.policyEpoch === policyEpoch &&
      existing.expiresAtMs > nowMs &&
      sameDispatchIdentity(existing.principal, principal)
    ) {
      return existing.credential;
    }
    const nodeId =
      typeof principal.source === "object" && principal.source.kind === "node" ? principal.source.nodeId : null;
    const claims: Record<string, unknown> = {
      tenantId: principal.tenantId ?? "default",
      projectId: principal.projectId ?? principal.repoId,
      repoId: principal.repoId,
      taskId: principal.taskId,
      executionId: principal.executionId,
      nodeId,
      claimFence: principal.claimFence ?? null,
      writerEpoch: principal.writerEpoch ?? null,
      policyEpoch,
      actionScopes: principal.actionScopes ?? defaultActionScopesForRole(principal.role),
      // Principal fields preserved verbatim for faithful reconstruction on verify.
      personId: principal.personId,
      runtimeSessionId: principal.runtimeSessionId,
      dispatchId: principal.dispatchId,
      role: principal.role,
      source: principal.source,
      expiresAt: principal.expiresAt,
      ...(principal.surfaces !== undefined ? { surfaces: principal.surfaces } : {}),
      ...(principal.reviewDecisionId !== undefined ? { reviewDecisionId: principal.reviewDecisionId } : {}),
      ...(principal.reviewTaskId !== undefined ? { reviewTaskId: principal.reviewTaskId } : {}),
      // Mark which optional fence fields were explicitly supplied on the principal so round-trip deepEqual matches.
      ...(principal.tenantId !== undefined ? { _hasTenantId: true } : {}),
      ...(principal.projectId !== undefined ? { _hasProjectId: true } : {}),
      ...(principal.claimFence !== undefined ? { _hasClaimFence: true } : {}),
      ...(principal.writerEpoch !== undefined ? { _hasWriterEpoch: true } : {}),
      ...(principal.policyEpoch !== undefined ? { _hasPolicyEpoch: true } : {}),
      ...(principal.actionScopes !== undefined ? { _hasActionScopes: true } : {}),
    };
    const jwt = await new SignJWT(claims)
      .setProtectedHeader({ alg: "EdDSA", typ: CAPABILITY_TOKEN_TYPE, kid: this.#kid })
      .setIssuer(input.issuer)
      .setSubject(principal.personId)
      .setAudience(input.audience)
      .setJti(`${principal.dispatchId}:${randomBytes(12).toString("base64url")}`)
      .setIssuedAt(Math.floor(nowMs / 1_000))
      .setExpirationTime(Math.floor(expiresAtMs / 1_000))
      .sign(this.#privateKey);
    const credential = `${CAPABILITY_CLIENT_PREFIX}${principal.dispatchId}:${jwt}`;
    // Retain record for hostSettlement grace window after expiry; bounded by maxDispatches.
    const retentionMs = Math.max(expiresAtMs - nowMs, 0) + runtimeExecutionLifetimeMs;
    this.#dispatches.set(
      principal.dispatchId,
      {
        principal,
        credential,
        tokenDigest: tokenDigest(credential),
        issuedAtMs: nowMs,
        expiresAtMs,
        policyEpoch,
        revoked: false,
      },
      { ttlMs: retentionMs, now: nowMs },
    );
    return credential;
  }

  async verify(input: {
    readonly credential: string;
    readonly audience: string;
    readonly issuer?: string;
    readonly nowMs?: number;
    readonly currentFence?: ExecutionFenceSnapshot;
  }): Promise<{ readonly principal: RuntimeExecutionPrincipal; readonly claims: ExecutionCapabilityClaims }> {
    const nowMs = input.nowMs ?? Date.now();
    const parsed = parseCapabilityToken(input.credential);
    if (!parsed) throw executionCredentialRejected("authentication");
    const segments = parsed.jwt.split(".");
    if (
      segments.length !== 3 ||
      segments.some((segment) => Buffer.from(segment, "base64url").toString("base64url") !== segment)
    ) {
      throw executionCredentialRejected("authentication", {
        ...(parsed.dispatchIdHint ? { dispatchId: parsed.dispatchIdHint } : {}),
        detail: "Capability token encoding is non-canonical.",
      });
    }
    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(parsed.jwt, this.#publicKey, {
        algorithms: ["EdDSA"],
        typ: CAPABILITY_TOKEN_TYPE,
        audience: input.audience,
        ...(input.issuer ? { issuer: input.issuer } : {}),
        currentDate: new Date(nowMs),
      });
      payload = verified.payload as Record<string, unknown>;
    } catch (error) {
      if (error instanceof Error && error.name === "JWTExpired") {
        const dispatchId = parsed.dispatchIdHint;
        const entry = dispatchId ? this.#dispatches.get(dispatchId, nowMs) : undefined;
        throw executionCredentialRejected("expired", {
          ...(entry ? { expiresAt: entry.principal.expiresAt, role: entry.principal.role } : {}),
          ...(dispatchId ? { dispatchId } : {}),
        });
      }
      throw executionCredentialRejected("authentication", {
        ...(parsed.dispatchIdHint ? { dispatchId: parsed.dispatchIdHint } : {}),
        detail: "Capability token cryptographic verification failed.",
      });
    }
    const principal = reconstructPrincipal(payload);
    if (!isValidExecutionPrincipal(principal, nowMs)) {
      throw executionCredentialRejected("scope", {
        ...(typeof payload.dispatchId === "string" ? { dispatchId: payload.dispatchId } : {}),
        detail: "Capability token carries an invalid execution principal shape.",
      });
    }
    if (parsed.dispatchIdHint !== undefined && parsed.dispatchIdHint !== principal.dispatchId) {
      throw executionCredentialRejected("authentication", {
        dispatchId: principal.dispatchId,
        role: principal.role,
        detail: "Capability token prefix does not match signed dispatchId.",
      });
    }
    const expiresAtMs = Date.parse(principal.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      throw executionCredentialRejected("expired", {
        expiresAt: principal.expiresAt,
        dispatchId: principal.dispatchId,
        role: principal.role,
      });
    }
    const tokenPolicyEpoch = typeof payload.policyEpoch === "number" ? payload.policyEpoch : 0;
    const nodeId = typeof payload.nodeId === "string" ? payload.nodeId : null;
    const iatMs = typeof payload.iat === "number" ? payload.iat * 1_000 : undefined;
    if (
      this.revocations.isPolicyEpochStale(tokenPolicyEpoch) ||
      this.revocations.isDispatchRevoked(principal.dispatchId, nowMs) ||
      this.revocations.isPersonRevokedAt(principal.personId, iatMs, nowMs) ||
      (nodeId !== null && this.revocations.isNodeRevokedAt(nodeId, iatMs, nowMs))
    ) {
      throw executionCredentialRejected("revoked", {
        dispatchId: principal.dispatchId,
        role: principal.role,
      });
    }
    const entry = this.#dispatches.get(principal.dispatchId, nowMs);
    if (entry !== undefined && (entry.revoked || entry.tokenDigest !== tokenDigest(input.credential))) {
      throw executionCredentialRejected("revoked", {
        dispatchId: principal.dispatchId,
        role: principal.role,
      });
    }
    if (input.currentFence) {
      assertCapabilityFenceMatches(
        {
          dispatchId: principal.dispatchId,
          role: principal.role,
          claimFence: typeof payload.claimFence === "string" ? payload.claimFence : null,
          writerEpoch: typeof payload.writerEpoch === "number" ? payload.writerEpoch : null,
          policyEpoch: tokenPolicyEpoch,
        },
        input.currentFence,
      );
    }
    if (entry === undefined) {
      // Re-hydrate a cryptographically verified token into the restarted daemon's bounded dispatch
      // registry so adopted workers survive daemon stop/start and subsequent readPrincipal checks.
      const retentionMs = Math.max(expiresAtMs - nowMs, 0) + runtimeExecutionLifetimeMs;
      this.#dispatches.set(
        principal.dispatchId,
        {
          principal,
          credential: input.credential,
          tokenDigest: tokenDigest(input.credential),
          issuedAtMs: iatMs ?? nowMs,
          expiresAtMs,
          policyEpoch: tokenPolicyEpoch,
          revoked: false,
        },
        { ttlMs: retentionMs, now: nowMs },
      );
    }
    const claims: ExecutionCapabilityClaims = {
      tenantId: String(payload.tenantId),
      projectId: String(payload.projectId),
      repoId: principal.repoId,
      taskId: principal.taskId,
      executionId: principal.executionId,
      nodeId,
      claimFence: typeof payload.claimFence === "string" ? payload.claimFence : null,
      writerEpoch: typeof payload.writerEpoch === "number" ? payload.writerEpoch : null,
      policyEpoch: tokenPolicyEpoch,
      actionScopes: Array.isArray(payload.actionScopes) ? (payload.actionScopes as readonly string[]) : [],
      aud: input.audience,
      exp: typeof payload.exp === "number" ? payload.exp : Math.floor(expiresAtMs / 1_000),
    };
    return { principal, claims };
  }

  readPrincipal(
    dispatchId: string,
    options?: { readonly hostSettlement?: boolean; readonly nowMs?: number },
  ): RuntimeExecutionPrincipal | undefined {
    const nowMs = options?.nowMs ?? Date.now();
    const entry = this.#dispatches.get(dispatchId, nowMs);
    if (!entry) {
      if (this.revocations.isDispatchRevoked(dispatchId, nowMs)) {
        throw executionCredentialRejected("revoked", { dispatchId });
      }
      return undefined;
    }
    if (
      entry.revoked ||
      this.revocations.isDispatchRevoked(dispatchId, nowMs) ||
      this.revocations.isPolicyEpochStale(entry.policyEpoch) ||
      this.revocations.isPersonRevokedAt(entry.principal.personId, entry.issuedAtMs, nowMs) ||
      (typeof entry.principal.source === "object" &&
        entry.principal.source.kind === "node" &&
        this.revocations.isNodeRevokedAt(entry.principal.source.nodeId, entry.issuedAtMs, nowMs))
    ) {
      throw executionCredentialRejected("revoked", {
        dispatchId,
        role: entry.principal.role,
      });
    }
    const candidateRole = entry.principal.role;
    if (!isValidExecutionPrincipal(entry.principal as unknown, nowMs)) {
      throw executionCredentialRejected("scope", {
        dispatchId,
        role: candidateRole,
        detail: `Dispatch ${dispatchId} principal metadata is invalid.`,
      });
    }
    if (!options?.hostSettlement && (!Number.isFinite(entry.expiresAtMs) || entry.expiresAtMs <= nowMs)) {
      throw executionCredentialRejected("expired", {
        expiresAt: entry.principal.expiresAt,
        dispatchId: entry.principal.dispatchId,
        role: entry.principal.role,
      });
    }
    return entry.principal;
  }

  revokeDispatch(dispatchId: string, nowMs = Date.now()): RuntimeExecutionPrincipal["role"] | undefined {
    const entry = this.#dispatches.get(dispatchId, nowMs);
    if (entry) entry.revoked = true;
    this.revocations.revokeDispatch(dispatchId, nowMs);
    return entry?.principal.role;
  }

  clear(): void {
    this.#dispatches.clear();
  }
}

function reconstructPrincipal(payload: Record<string, unknown>): RuntimeExecutionPrincipal {
  return {
    personId: payload.personId as string,
    repoId: payload.repoId as string,
    runtimeSessionId: payload.runtimeSessionId as string,
    dispatchId: payload.dispatchId as string,
    taskId: (payload.taskId ?? null) as string | null,
    executionId: (payload.executionId ?? null) as string | null,
    role: payload.role as RuntimeExecutionPrincipal["role"],
    source: payload.source as RuntimeExecutionPrincipal["source"],
    expiresAt: payload.expiresAt as string,
    ...(payload.surfaces !== undefined ? { surfaces: payload.surfaces as readonly string[] } : {}),
    ...(payload.reviewDecisionId !== undefined ? { reviewDecisionId: payload.reviewDecisionId as string } : {}),
    ...(payload.reviewTaskId !== undefined ? { reviewTaskId: payload.reviewTaskId as string } : {}),
    ...(payload._hasTenantId === true && typeof payload.tenantId === "string" ? { tenantId: payload.tenantId } : {}),
    ...(payload._hasProjectId === true && typeof payload.projectId === "string"
      ? { projectId: payload.projectId }
      : {}),
    ...(payload._hasClaimFence === true ? { claimFence: (payload.claimFence ?? null) as string | null } : {}),
    ...(payload._hasWriterEpoch === true ? { writerEpoch: (payload.writerEpoch ?? null) as number | null } : {}),
    ...(payload._hasPolicyEpoch === true && typeof payload.policyEpoch === "number"
      ? { policyEpoch: payload.policyEpoch }
      : {}),
    ...(payload._hasActionScopes === true && Array.isArray(payload.actionScopes)
      ? { actionScopes: payload.actionScopes as readonly string[] }
      : {}),
  };
}
