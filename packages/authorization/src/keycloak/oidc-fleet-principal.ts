import { keycloakTlsFailure } from "./keycloak-tls-error.ts";
import { KeycloakPolicyAdapter } from "./keycloak-policy-adapter.ts";
import type { IdentityAuthenticationContext } from "@harness-anything/kernel";
import {
  managedClientScopePolicy,
  identityFleetPrincipalPolicy,
} from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import type { KeycloakAuthorityRuntime } from "./authority-runtime.ts";
import { isCompactJws, LocalJwksVerifier } from "./local-jwks-verifier.ts";

const admission = identityFleetPrincipalPolicy.defaultValue;

function transportFailure(cause: unknown, message: string): Error {
  const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : "";
  return (
    keycloakTlsFailure(cause) ??
    Object.assign(new Error(`${message}${detail}`), {
      code: "daemon_error",
      cause,
    })
  );
}

export async function verifyFleetReplica<T extends IdentityAuthenticationContext>(input: {
  readonly auth: T;
  readonly url: string;
  readonly issuerUrl: string;
  readonly realm: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly getClientSecret?: () => string;
  readonly adminAccessToken?: string;
  readonly getAdminAccessToken?: () => Promise<string>;
  readonly fetch: typeof globalThis.fetch;
  readonly now: number;
  readonly jwksVerifier?: LocalJwksVerifier;
  readonly readNode: (nodeId: string) => Promise<
    | {
        readonly personId: string;
        readonly state: string;
        readonly revocation: string;
      }
    | undefined
  >;
}): Promise<(T & IdentityAuthenticationContext) | null> {
  const token = input.auth.humanAccessToken,
    node = input.auth.nodePrincipal;
  if (!token || !node) return null;
  const realmPath = `/realms/${encodeURIComponent(input.realm)}`,
    expectedClientId = `${admission.nodeClientPrefix}${node.nodeId}`,
    expectedIssuer = `${input.issuerUrl.replace(/\/$/u, "")}${realmPath}`,
    reject = () =>
      Object.assign(new Error("The Fleet replica credential was rejected by the identity authority."), {
        code: "fleet_replica_credential_rejected",
      }),
    request = async (url: string, init: RequestInit): Promise<Response> => {
      try {
        return await input.fetch(url, init);
      } catch (cause) {
        throw transportFailure(cause, "Keycloak could not be reached to verify the Fleet replica credential.");
      }
    };

  if (isCompactJws(token)) {
    const verifier = input.jwksVerifier ?? new LocalJwksVerifier();
    let claims: Record<string, unknown>;
    try {
      claims = (await verifier.verifyJwt({
        token,
        url: input.url,
        issuer: expectedIssuer,
        realm: input.realm,
        audience: input.clientId,
        fetch: input.fetch,
        now: input.now,
      })) as Record<string, unknown>;
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "daemon_error" || code === "keycloak_tls_certificate_error") throw error;
      if (code === "keycloak_jwks_unavailable" || code === "keycloak_jwks_invalid") {
        throw transportFailure(error, "Keycloak JWKS could not be reached to verify the Fleet replica credential.");
      }
      throw reject();
    }
    const personClaim = claims[admission.personClaim];
    if (typeof personClaim === "string" && personClaim.length > 0) return null;
    const authorizedParty = claims[admission.authorizedPartyClaim];
    const subjectClaim = claims[admission.subjectClaim];
    const expiresAt =
      typeof claims[admission.expiryClaim] === "number" ? (claims[admission.expiryClaim] as number) * 1_000 : 0;
    const iatMs = typeof claims.iat === "number" ? claims.iat * 1_000 : undefined;
    if (
      authorizedParty !== expectedClientId ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= input.now ||
      typeof subjectClaim !== "string" ||
      subjectClaim.length === 0 ||
      verifier.revocations.isNodeRevokedAt(node.nodeId, iatMs, input.now) ||
      verifier.revocations.isSubjectRevokedAt(subjectClaim, iatMs, input.now)
    ) {
      if (typeof authorizedParty === "string" && authorizedParty.startsWith(admission.nodeClientPrefix)) throw reject();
      return null;
    }
    const cachedNode = verifier.getCachedNodeStatus(input.url, input.realm, node.nodeId, input.now);
    if (cachedNode && (!cachedNode.active || cachedNode.personId !== node.personId)) throw reject();
    // Execution ownership alone does not authenticate a replica service account.
    if (cachedNode?.serviceAccountUserId !== undefined) {
      if (cachedNode.serviceAccountUserId !== subjectClaim) throw reject();
      return {
        ...input.auth,
        fleetReplicaPrincipal: { nodeId: node.nodeId, personId: cachedNode.personId, expiresAt },
      };
    }
    const epoch = verifier.revocations.currentPolicyEpoch();
    const adminAccessToken = input.adminAccessToken ?? (await input.getAdminAccessToken?.());
    if (!adminAccessToken) throw reject();
    const clientResponse = await request(
      `${input.url}/admin${realmPath}/clients?clientId=${encodeURIComponent(expectedClientId)}`,
      { redirect: "error", headers: { authorization: `Bearer ${adminAccessToken}` } },
    );
    if (!clientResponse.ok) throw reject();
    const clients = (await clientResponse.json()) as readonly {
        readonly id?: unknown;
        readonly clientId?: unknown;
        readonly enabled?: unknown;
        readonly serviceAccountsEnabled?: unknown;
        readonly fullScopeAllowed?: unknown;
      }[],
      client = clients.find((candidate) => candidate.clientId === expectedClientId);
    if (
      typeof client?.id !== "string" ||
      client.id.length === 0 ||
      client.enabled !== true ||
      client.serviceAccountsEnabled !== true ||
      client.fullScopeAllowed !== managedClientScopePolicy.defaultValue.fullScopeAllowed
    )
      throw reject();
    const userResponse = await request(
      `${input.url}/admin${realmPath}/clients/${encodeURIComponent(client.id)}/service-account-user`,
      { redirect: "error", headers: { authorization: `Bearer ${adminAccessToken}` } },
    );
    if (!userResponse.ok) throw reject();
    const user = (await userResponse.json()) as { readonly id?: unknown; readonly enabled?: boolean };
    if (user.id !== subjectClaim || user.enabled !== admission.activeValue) throw reject();
    const current = await input
      .readNode(node.nodeId)
      .catch((cause: unknown) =>
        Promise.reject(transportFailure(cause, "Keycloak could not be reached to verify the Fleet node registration.")),
      );
    if (verifier.revocations.isPolicyEpochStale(epoch)) throw reject();
    if (
      !current ||
      current.personId !== node.personId ||
      current.state !== "active" ||
      current.revocation !== "complete"
    )
      throw reject();
    verifier.setCachedNodeStatus(
      input.url,
      input.realm,
      node.nodeId,
      { personId: current.personId, active: true, serviceAccountUserId: subjectClaim },
      input.now,
    );
    return {
      ...input.auth,
      fleetReplicaPrincipal: { nodeId: node.nodeId, personId: current.personId, expiresAt },
    };
  }

  const clientSecret = input.clientSecret ?? input.getClientSecret?.() ?? "";
  const response = await request(`${input.url}${realmPath}/protocol/openid-connect/token/introspect`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: input.clientId, client_secret: clientSecret, token }),
  });
  if (!response.ok) return null;
  const claims = (await response.json()) as Record<string, unknown>;
  const personClaim = claims[admission.personClaim];
  if (typeof personClaim === "string" && personClaim.length > 0) return null;
  const authorizedParty = claims[admission.authorizedPartyClaim];
  if (claims[admission.activeClaim] !== admission.activeValue || authorizedParty !== expectedClientId) {
    // A device-login token also uses the node client as `azp`, but carries the
    // verified person's claim rather than the service-account subject. Let the
    // existing human admission path handle it; rejecting it here would make
    // interactive edge replication fail before `verifyFleetHuman` runs.
    if (typeof authorizedParty === "string" && authorizedParty.startsWith(admission.nodeClientPrefix)) throw reject();
    return null;
  }
  const expiresAt =
    typeof claims[admission.expiryClaim] === "number" ? (claims[admission.expiryClaim] as number) * 1_000 : 0;
  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= input.now ||
    claims[admission.issuerClaim] !== expectedIssuer ||
    ![claims[admission.audienceClaim]].flat().includes(input.clientId) ||
    typeof claims[admission.subjectClaim] !== "string" ||
    (claims[admission.subjectClaim] as string).length === 0
  )
    throw reject();
  const adminAccessToken = input.adminAccessToken ?? (await input.getAdminAccessToken?.());
  if (!adminAccessToken) throw reject();
  const clientResponse = await request(
    `${input.url}/admin${realmPath}/clients?clientId=${encodeURIComponent(expectedClientId)}`,
    { redirect: "error", headers: { authorization: `Bearer ${adminAccessToken}` } },
  );
  if (!clientResponse.ok) throw reject();
  const clients = (await clientResponse.json()) as readonly {
      readonly id?: unknown;
      readonly clientId?: unknown;
      readonly enabled?: unknown;
      readonly serviceAccountsEnabled?: unknown;
      readonly fullScopeAllowed?: unknown;
    }[],
    client = clients.find((candidate) => candidate.clientId === expectedClientId);
  if (
    typeof client?.id !== "string" ||
    client.id.length === 0 ||
    client.enabled !== true ||
    client.serviceAccountsEnabled !== true ||
    client.fullScopeAllowed !== managedClientScopePolicy.defaultValue.fullScopeAllowed
  )
    throw reject();
  // UserRepresentation has no owning-client field; this endpoint binds the subject to this client.
  const userResponse = await request(
    `${input.url}/admin${realmPath}/clients/${encodeURIComponent(client.id)}/service-account-user`,
    {
      redirect: "error",
      headers: { authorization: `Bearer ${adminAccessToken}` },
    },
  );
  if (!userResponse.ok) throw reject();
  const user = (await userResponse.json()) as {
    readonly id?: unknown;
    readonly enabled?: boolean;
  };
  if (user.id !== claims[admission.subjectClaim] || user.enabled !== admission.activeValue) throw reject();
  const current = await input
    .readNode(node.nodeId)
    .catch((cause: unknown) =>
      Promise.reject(transportFailure(cause, "Keycloak could not be reached to verify the Fleet node registration.")),
    );
  if (!current || current.personId !== node.personId || current.state !== "active" || current.revocation !== "complete")
    throw reject();
  return {
    ...input.auth,
    fleetReplicaPrincipal: { nodeId: node.nodeId, personId: current.personId, expiresAt },
  };
}

/**
 * The resource server independently checks a transient human token against its own authority.
 * Signed JWTs are verified locally and lock-free via cached JWKS (`jose.jwtVerify`) with bounded
 * user-status caching and revocation epoch enforcement (0 Keycloak HTTP calls in warm state).
 */
export async function verifyFleetHuman<T extends IdentityAuthenticationContext>(input: {
  readonly auth: T;
  readonly url: string;
  readonly issuerUrl: string;
  readonly realm: string;
  readonly clientId: string;
  readonly expectedAzps?: readonly { readonly clientId: string; readonly personId?: string }[];
  readonly certificate?: string;
  readonly servername?: string;
  readonly clientSecret?: string;
  readonly getClientSecret?: () => string;
  readonly adminAccessToken?: string;
  readonly getAdminAccessToken?: () => Promise<string>;
  readonly fetch: typeof fetch;
  readonly now: number;
  readonly jwksVerifier?: LocalJwksVerifier;
  readonly runtime?: KeycloakAuthorityRuntime;
}): Promise<T & IdentityAuthenticationContext> {
  const token = input.auth.humanAccessToken;
  const reject = () =>
    Object.assign(new Error("The command requires an active personal Keycloak access token issued for this center."), {
      code: "human_confirmation_required",
    });
  if (!token) throw reject();
  const realmPath = `/realms/${encodeURIComponent(input.realm)}`;
  const expectedIssuer = `${input.issuerUrl.replace(/\/$/u, "")}${realmPath}`;
  const verifier = input.jwksVerifier ?? input.runtime?.jwks;
  const request = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await input.fetch(url, init);
    } catch (cause) {
      throw transportFailure(cause, "Keycloak could not be reached to verify the human access token.");
    }
  };

  let claims: Record<string, unknown>;
  let verifiedViaJwks = false;

  if (isCompactJws(token)) {
    const activeVerifier = verifier ?? new LocalJwksVerifier();
    try {
      claims = (await activeVerifier.verifyJwt({
        token,
        url: input.url,
        issuer: expectedIssuer,
        realm: input.realm,
        audience: input.clientId,
        fetch: input.fetch,
        now: input.now,
      })) as Record<string, unknown>;
      verifiedViaJwks = true;
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "daemon_error" || code === "keycloak_tls_certificate_error") throw error;
      if (code === "keycloak_jwks_unavailable" || code === "keycloak_jwks_invalid") {
        throw transportFailure(error, "Keycloak JWKS could not be reached to verify the human access token.");
      }
      // Fail closed on signature/claim mismatch; never fall back to introspection for a rejected JWT.
      throw reject();
    }
  } else {
    const clientSecret = input.clientSecret ?? input.getClientSecret?.() ?? "";
    const response = await request(`${input.url}${realmPath}/protocol/openid-connect/token/introspect`, {
      method: "POST",
      body: new URLSearchParams({ client_id: input.clientId, client_secret: clientSecret, token }),
    });
    if (!response.ok) throw reject();
    claims = (await response.json()) as Record<string, unknown>;
  }

  const authorizedParty = claims[admission.authorizedPartyClaim];
  const personClaim = claims[admission.personClaim];
  const subjectClaim = claims[admission.subjectClaim];
  const expiresAt =
    typeof claims[admission.expiryClaim] === "number" ? (claims[admission.expiryClaim] as number) * 1_000 : 0;
  const iatMs = typeof claims.iat === "number" ? claims.iat * 1_000 : undefined;
  if (
    (!verifiedViaJwks && claims[admission.activeClaim] !== admission.activeValue) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= input.now ||
    claims[admission.issuerClaim] !== expectedIssuer ||
    typeof authorizedParty !== "string" ||
    authorizedParty.length === 0 ||
    (authorizedParty.startsWith(admission.nodeClientPrefix) &&
      authorizedParty !== `${admission.nodeClientPrefix}${input.auth.nodePrincipal?.nodeId}`) ||
    (input.expectedAzps !== undefined &&
      !input.expectedAzps.some(
        (expected) =>
          authorizedParty === expected.clientId &&
          (expected.personId === undefined || personClaim === expected.personId),
      )) ||
    ![claims[admission.audienceClaim]].flat().includes(input.clientId) ||
    typeof subjectClaim !== "string" ||
    subjectClaim.length === 0 ||
    typeof personClaim !== "string" ||
    personClaim.length === 0
  )
    throw reject();

  const nodeIdFromAzp = authorizedParty.startsWith(admission.nodeClientPrefix)
    ? authorizedParty.slice(admission.nodeClientPrefix.length)
    : undefined;
  if (
    verifiedViaJwks &&
    verifier &&
    (verifier.revocations.isPersonRevokedAt(personClaim, iatMs, input.now) ||
      verifier.revocations.isSubjectRevokedAt(subjectClaim, iatMs, input.now) ||
      (nodeIdFromAzp !== undefined && verifier.revocations.isNodeRevokedAt(nodeIdFromAzp, iatMs, input.now)))
  )
    throw reject();

  const cachedUser = verifiedViaJwks
    ? verifier?.getCachedUserStatus(input.url, input.realm, subjectClaim, input.now)
    : undefined;
  if (cachedUser !== undefined) {
    if (!cachedUser.enabled || cachedUser.isServiceAccount || cachedUser.personId !== personClaim) throw reject();
  } else {
    const adminAccessToken = input.adminAccessToken ?? (await input.getAdminAccessToken?.());
    if (!adminAccessToken) throw reject();
    const userResponse = await request(`${input.url}/admin${realmPath}/users/${encodeURIComponent(subjectClaim)}`, {
      headers: { authorization: `Bearer ${adminAccessToken}` },
    });
    if (!userResponse.ok) throw reject();
    const user = (await userResponse.json()) as {
      readonly enabled?: boolean;
      readonly serviceAccountClientId?: string;
      readonly attributes?: Readonly<Record<string, readonly string[]>>;
    };
    const status = {
      enabled: user.enabled === true,
      isServiceAccount: Boolean(user.serviceAccountClientId),
      personId: user.attributes?.harness_person_id?.[0],
    };
    if (verifiedViaJwks) verifier?.setCachedUserStatus(input.url, input.realm, subjectClaim, status, input.now);
    if (!status.enabled || status.isServiceAccount || status.personId !== personClaim) throw reject();
  }

  return {
    ...input.auth,
    oidcPrincipal: {
      provider: new KeycloakPolicyAdapter(
        {
          url: input.url,
          issuer: expectedIssuer,
          realm: input.realm,
          resourceServerClientId: input.clientId,
        },
        input.fetch,
        undefined,
        input.runtime,
      ),
      personId: personClaim,
      subject: subjectClaim,
      azp: authorizedParty,
      scopes:
        typeof claims[admission.scopeClaim] === "string"
          ? (claims[admission.scopeClaim] as string).split(/\s+/u).filter(Boolean)
          : [],
      expiresAt,
      accessToken: token,
      authority: {
        url: input.url,
        issuer: expectedIssuer,
        realm: input.realm,
        clientId: input.clientId,
        ...(input.certificate ? { certificate: input.certificate } : {}),
        ...(input.servername ? { servername: input.servername } : {}),
      },
    },
  };
}
