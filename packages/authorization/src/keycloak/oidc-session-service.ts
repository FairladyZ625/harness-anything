import { keycloakTlsFailure } from "./keycloak-tls-error.ts";
/** @slice-activation Identity provider plugin keeps the provider-neutral daemon composition root on the Keycloak implementation boundary. */
import type { ManagedRbacListener } from "@harness-anything/kernel";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { consumeKnownError, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import type {
  DeviceLoginRequest,
  OidcLoginAuthority,
  OidcSessionPorts,
  OidcSessionStorePort,
  StoredSession,
} from "@harness-anything/kernel";
import {
  clientFields,
  coded,
  decodeJwtPayload,
  extractTransientTransportCode,
  realmRoles,
  requiredNumber,
  requiredString,
  transientTransportFailure,
  unavailable,
  withBoundedLoginTransportRetry,
} from "./oidc-session-helpers.ts";
import { withSessionStoreLock } from "./oidc-session-store-lock.ts";
import type { IdentityAuthenticationContext } from "@harness-anything/kernel";
import type { KeycloakEdgeLogin, KeycloakSessionHost } from "./session-host.ts";
import { keycloakConsoleUrl, managedRbacListenerUrl, managedRbacSessionStore } from "./managed-rbac-service.ts";
import { readRegularListenerCertificateIfPresent } from "./managed-rbac-listener-certificate.ts";
import { KeycloakPolicyAdapter } from "./keycloak-policy-adapter.ts";
import { verifyFleetHuman, verifyFleetReplica } from "./oidc-fleet-principal.ts";
import type { FleetDeviceLoginNotice } from "@harness-anything/kernel";
import {
  identityAdminNotFoundPolicy,
  identityFleetPrincipalPolicy,
} from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import { openDeviceConfirmationGateway, type DeviceConfirmationGateway } from "./oidc-device-confirmation-gateway.ts";
import { authorityForIssuer, issuerForAuthority } from "./issuer-authority.ts";
import { KeycloakAuthorityRuntime } from "./authority-runtime.ts";

export type { DeviceLoginRequest, OidcLoginAuthority, OidcSessionPorts } from "@harness-anything/kernel";

interface RbacConfig {
  readonly mode?: string;
  readonly url: string;
  readonly realm: string;
  readonly clientId?: string;
  readonly certificate?: string;
  readonly servername?: string;
  readonly listener?: ManagedRbacListener;
}

interface PendingLogin {
  readonly generation: number;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly createdAt: number;
  readonly authority: OidcLoginAuthority;
  readonly issuer: string;
  readonly loginTarget?: string;
}

interface PendingDeviceLogin {
  readonly notice: FleetDeviceLoginNotice;
  readonly authority: OidcLoginAuthority;
  readonly issuer: string;
  readonly loginTarget?: string;
  readonly deviceCode: string;
  readonly verifier: string;
  readonly expiresAt: number;
  interval: number;
  nextPollAt: number;
  lastTransportError?: string;
  gateway?: DeviceConfirmationGateway;
}

/** What one use of the session finds. `unavailable` is set when Keycloak could not be asked to renew it. */
interface SessionUse {
  readonly session: StoredSession | undefined;
  readonly unavailable?: Error;
  readonly rejected?: boolean;
  readonly expired?: boolean;
}

type KeycloakStoredAuthority = NonNullable<StoredSession["authority"]> & {
  readonly realm?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
};

interface StatCachedValue<T> {
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
  readonly ino: bigint;
  readonly value: T;
}

interface CenterToken {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly url: string;
  readonly realm: string;
  readonly issuer: string;
}

/** A use this close to the access token's end renews it, so the token a request carries outlives the request. */
const renewalMarginMs = 30_000;
const nodeRenewalMarginMs = 300_000;
const backgroundRenewalPollMs = 10_000;
/** 144 bits (>= 128 bits) of CSPRNG entropy encoded as printable URL-safe base64url. */
const temporaryPasswordBytes = 18;
/** Align center/OIDC HTTP bounds with KeycloakPolicyAdapter.#fetch so a hung peer releases the write slot. */
const defaultOidcRequestTimeoutMs = 10_000;

/**
 * Daemon-owned PKCE and Device session. Refresh tokens stay here; a short-lived access token may
 * accompany a fleet request as transient authentication metadata.
 * Access tokens stay short-lived. Ordinary SSO and offline idle limits are separate provider
 * policies; an offline token's refresh_expires_in does not set a local session deadline.
 */
export class OidcSessionService {
  readonly #rbacRoot: string;
  readonly #host: KeycloakSessionHost;
  readonly #ports: OidcSessionPorts;
  readonly #centers: KeycloakSessionHost["centers"];
  readonly #requestTimeoutMs: number;
  #pending: PendingLogin | undefined;
  #centerTokenCache: CenterToken | undefined;
  #loginGeneration = 0;
  #sessionGeneration = 0;
  #renewal:
    | { readonly issuer: string; readonly refreshToken: string; readonly promise: Promise<SessionUse> }
    | undefined;
  #device: PendingDeviceLogin | undefined;
  readonly #deviceRequests = new Map<string, DeviceLoginRequest>();
  readonly #pendingAuthoritySyncTargets = new Set<string>();
  #writes: Promise<unknown> = Promise.resolve();
  readonly #sessionStores = new Map<string, OidcSessionStorePort>();
  readonly #sessionStoreKeys = new WeakMap<OidcSessionStorePort, string>();
  readonly #backgroundRenewals = new Set<Promise<void>>();
  #backgroundRenewalFailure: { readonly error: unknown } | undefined;
  #renewalTimer: ReturnType<typeof setInterval> | undefined;
  readonly #renewalPollMs: number;
  #closed = false;
  #authorityRuntime: KeycloakAuthorityRuntime | undefined;
  #authorityRuntimeSecret: string | undefined;
  #configCache: StatCachedValue<RbacConfig> | undefined;
  #clientSecretCache: StatCachedValue<string> | undefined;

  constructor(
    userRoot: string,
    host: KeycloakSessionHost,
    ports: Partial<OidcSessionPorts> = {},
    options: { readonly requestTimeoutMs?: number; readonly renewalPollIntervalMs?: number } = {},
  ) {
    this.#host = host;
    this.#rbacRoot = path.join(userRoot, "rbac");
    this.#centers = host.centers;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? defaultOidcRequestTimeoutMs;
    this.#renewalPollMs = options.renewalPollIntervalMs ?? backgroundRenewalPollMs;
    this.#ports = {
      fetch,
      now: Date.now,
      randomBytes,
      sessionStore: (issuer, realm) => managedRbacSessionStore(userRoot, issuer, realm),
      ...ports,
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#renewalTimer !== undefined) clearInterval(this.#renewalTimer);
    this.#renewalTimer = undefined;
    this.#sessionStores.clear();
    await Promise.all(this.#backgroundRenewals);
    this.#sessionStores.clear();
    this.#authorityRuntime?.clear();
    this.#configCache = undefined;
    this.#clientSecretCache = undefined;
    if (this.#backgroundRenewalFailure) throw this.#backgroundRenewalFailure.error;
  }

  async begin(redirectUri: string, loginTarget?: string): Promise<Record<string, unknown>> {
    const redirect = new URL(redirectUri);
    if (redirect.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(redirect.hostname))
      throw coded("oidc_redirect_invalid", "OIDC callback must use a loopback HTTP address.");
    // This daemon owns one browser login. Claim it before remote discovery can yield.
    const generation = ++this.#loginGeneration;
    this.#pending = undefined;
    const { authority, issuer } = await this.#centerIdentity(loginTarget, true);
    this.#assertLoginGeneration(generation);
    const verifier = this.#ports.randomBytes(32).toString("base64url"),
      state = this.#ports.randomBytes(24).toString("base64url"),
      challenge = createHash("sha256").update(verifier).digest("base64url");
    this.#pending = {
      generation,
      state,
      verifier,
      redirectUri: redirect.toString(),
      createdAt: this.#ports.now(),
      authority,
      issuer,
      ...(loginTarget ? { loginTarget } : {}),
    };
    // Under a listener Keycloak serves its login pages from the listener's hostname, so the browser starts there.
    const authorizationUrl = new URL(
      `${authority.browserUrl ?? authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/auth`,
    );
    authorizationUrl.search = new URLSearchParams({
      client_id: authority.clientId,
      redirect_uri: redirect.toString(),
      response_type: "code",
      scope: authority.clientId.startsWith("harness-node-")
        ? "openid profile email offline_access"
        : "openid profile email",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return { ok: true, authorizationUrl: authorizationUrl.toString(), state };
  }

  async complete(code: string, state: string): Promise<Record<string, unknown>> {
    const pending = this.#pending;
    if (!pending || pending.state !== state || this.#ports.now() - pending.createdAt > 5 * 60_000)
      throw coded("oidc_state_invalid", "OIDC callback state is missing, mismatched, or expired.");
    this.#pending = undefined;
    const authority = pending.authority,
      tokenUrl = `${authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/token`,
      tokenResponse = await this.#fetchAuthority(authority, tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          ...clientFields(authority),
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.verifier,
        }),
      });
    if (!tokenResponse.ok)
      throw coded("oidc_code_rejected", `Keycloak token exchange returned HTTP ${tokenResponse.status}.`);
    return this.#acceptTokens(
      (await tokenResponse.json()) as Record<string, unknown>,
      authority,
      pending.issuer,
      pending.loginTarget,
      pending.generation,
    );
  }

  #assertLoginGeneration(generation: number): void {
    if (generation !== this.#loginGeneration)
      throw coded("oidc_login_superseded", "A newer login or logout superseded this sign-in attempt.");
  }

  async beginDevice(
    loginTarget?: string,
    authorityOverride?: OidcLoginAuthority,
    expiresAtLimit?: number,
  ): Promise<Record<string, unknown>> {
    if (this.#device) {
      const previous = this.#device;
      this.#device = undefined;
      await this.#closeDeviceGateway(previous);
      await this.#reportDevice(previous, false);
    }
    const verifier = this.#ports.randomBytes(32).toString("base64url");
    let authority: OidcLoginAuthority;
    let issuer: string;
    let response: Response;
    try {
      authority = authorityOverride ?? (await withBoundedLoginTransportRetry(() => this.#loginAuthority(loginTarget)));
      issuer = await withBoundedLoginTransportRetry(() => this.#issuer(authority));
      this.#centers.write(loginTarget, { authority, issuer });
      response = await withBoundedLoginTransportRetry(() =>
        this.#fetchAuthority(
          authority,
          `${authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/auth/device`,
          {
            method: "POST",
            body: new URLSearchParams({
              ...clientFields(authority),
              scope: authority.clientId.startsWith("harness-node-")
                ? "openid profile email offline_access"
                : "openid profile email",
              code_challenge: createHash("sha256").update(verifier).digest("base64url"),
              code_challenge_method: "S256",
            }),
          },
        ),
      );
    } catch (error) {
      throw normalizeDeviceTransportFailure(error);
    }
    if (!response.ok)
      throw coded("oidc_device_rejected", `Keycloak device authorization returned HTTP ${response.status}.`);
    const device = (await response.json()) as Record<string, unknown>,
      interval = requiredNumber(device.interval, "interval"),
      createdAt = this.#ports.now(),
      expiresAt = Math.min(
        createdAt + requiredNumber(device.expires_in, "expires_in") * 1_000,
        expiresAtLimit ?? Number.POSITIVE_INFINITY,
      ),
      userCode = requiredString(device.user_code, "user_code"),
      verificationUri = deviceVerificationUri(
        authority,
        requiredString(device.verification_uri, "verification_uri"),
        userCode,
      ),
      notice = { userCode, createdAt, expiresAt, pending: true };
    const gateway = await this.#managedDeviceGateway(authority, verificationUri, expiresAt - createdAt);
    this.#device = {
      notice,
      authority,
      issuer,
      deviceCode: requiredString(device.device_code, "device_code"),
      verifier,
      interval,
      expiresAt,
      nextPollAt: this.#ports.now() + interval * 1_000,
      ...(loginTarget ? { loginTarget } : {}),
      ...(gateway ? { gateway } : {}),
    };
    this.#centers.write(loginTarget, { authority, issuer });
    try {
      await withBoundedLoginTransportRetry(() => this.#reportDevice(this.#device!, true));
    } catch (error) {
      throw normalizeDeviceTransportFailure(error);
    }
    return {
      ok: true,
      pending: true,
      verificationUri,
      ...(gateway ? { managedVerificationUri: gateway.verificationUri } : {}),
      userCode,
      interval,
      expiresAt,
    };
  }

  revokeDeviceSessions(nodeId: string): Promise<void> {
    this.#runtime().revokeNode(nodeId, this.#ports.now());
    return this.serialize(async () => {
      const center = await this.center(),
        authority = authorityForIssuer(center.url);
      await new KeycloakPolicyAdapter(
        { ...authority, resourceServerClientId: "harness-center" },
        (input, init) => this.#fetchAuthority(authority, input, init),
        undefined,
        this.#runtime(),
      ).revokeNodeConsent(center.accessToken, nodeId);
    });
  }

  receiveDeviceNotice(nodeId: string, personId: string, notice: FleetDeviceLoginNotice): void {
    const key = `${nodeId}:${notice.userCode}`;
    if (!notice.pending || notice.expiresAt <= this.#ports.now()) {
      this.#deviceRequests.delete(key);
      return;
    }
    const config = this.#config(),
      url = new URL(
        `${config.listener ? managedRbacListenerUrl(config.listener) : config.url}/realms/${encodeURIComponent(config.realm)}/device`,
      );
    url.searchParams.set("user_code", notice.userCode);
    this.#deviceRequests.set(key, {
      nodeId,
      personId,
      userCode: notice.userCode,
      createdAt: notice.createdAt,
      expiresAt: notice.expiresAt,
      verificationUriComplete: url.toString(),
    });
  }

  async deviceApproval(userCode: string, loginTarget?: string): Promise<Record<string, unknown>> {
    const session = await this.status(loginTarget),
      requests = session.deviceLoginRequests as readonly DeviceLoginRequest[] | undefined,
      request = requests?.find((item) => item.userCode === userCode);
    if (!request) throw coded("oidc_device_missing", "The device login request is no longer pending for this person.");
    return { ok: true, authorizationUrl: request.verificationUriComplete, listener: this.#config().listener ?? null };
  }

  async #reportDevice(pending: PendingDeviceLogin, active: boolean): Promise<void> {
    if (!pending.loginTarget) return;
    const notice = { ...pending.notice, pending: active };
    if (this.#ports.reportDevice) return this.#ports.reportDevice(pending.loginTarget, notice);
    const edge = this.#host.readFleetEdgeConfig(pending.loginTarget);
    if (!edge) return;
    await this.#host.reportFleetDeviceLogin(
      {
        hostname: edge.host,
        port: edge.port,
        ca: readFileSync(edge.caPath),
        servername: edge.servername,
        spkiSha256: edge.spkiSha256,
        nodeId: edge.nodeId,
        credential: edge.credential,
      },
      notice,
    );
  }

  pollDevice(): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      const pending = this.#device;
      if (!pending) throw coded("oidc_device_missing", "Start device login first.");
      if (this.#ports.now() >= pending.expiresAt) {
        this.#device = undefined;
        await this.#closeDeviceGateway(pending);
        await this.#reportDevice(pending, false);
        throw coded(
          "oidc_device_expired",
          pending.lastTransportError
            ? `Device authorization expired; the last Keycloak request failed: ${pending.lastTransportError}`
            : "Device authorization expired; start login again.",
        );
      }
      if (this.#ports.now() < pending.nextPollAt)
        return {
          ok: true,
          pending: true,
          interval: pending.interval,
        };
      let response: Response;
      try {
        response = await this.#fetchAuthority(
          pending.authority,
          `${pending.authority.url}/realms/${encodeURIComponent(pending.authority.realm)}/protocol/openid-connect/token`,
          {
            method: "POST",
            body: new URLSearchParams({
              ...clientFields(pending.authority),
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              device_code: pending.deviceCode,
              code_verifier: pending.verifier,
            }),
          },
        );
      } catch (error) {
        if (!tagDeviceTransportFailure(error)) throw error;
        const transportError = this.#host.errorMessageWithCause(error);
        pending.lastTransportError = transportError;
        pending.nextPollAt = this.#ports.now() + pending.interval * 1_000;
        throw error;
      }
      const result = (await response.json()) as Record<string, unknown>;
      delete pending.lastTransportError;
      if (!response.ok) {
        if (result.error === "invalid_grant") {
          this.#device = undefined;
          await this.#closeDeviceGateway(pending);
          await this.#reportDevice(pending, false);
          return this.beginDevice(pending.loginTarget, pending.authority, pending.expiresAt);
        }
        if (result.error === "authorization_pending" || result.error === "slow_down") {
          if (result.error === "slow_down") pending.interval += 5;
          pending.nextPollAt = this.#ports.now() + pending.interval * 1_000;
          return { ok: true, pending: true, interval: pending.interval };
        }
        this.#device = undefined;
        await this.#closeDeviceGateway(pending);
        await this.#reportDevice(pending, false);
        throw coded("oidc_device_rejected", `Device authorization ended: ${String(result.error)}.`);
      }
      this.#device = undefined;
      const accepted = await this.#acceptTokens(result, pending.authority, pending.issuer, pending.loginTarget);
      await this.#closeDeviceGateway(pending);
      await this.#reportDevice(pending, false);
      return accepted;
    });
  }

  async #managedDeviceGateway(
    authority: OidcLoginAuthority,
    verificationUri: string,
    expiresInMs: number,
  ): Promise<DeviceConfirmationGateway | undefined> {
    if (!authority.browserUrl || !authority.url.startsWith("https://")) return undefined;
    const endpoint = new URL(authority.url);
    if (!(endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost" || endpoint.hostname === "[::1]"))
      return undefined;
    return openDeviceConfirmationGateway(authority, verificationUri, expiresInMs, this.#ports.fetch, this.#host);
  }

  async #closeDeviceGateway(pending: PendingDeviceLogin): Promise<void> {
    await pending.gateway?.close();
  }

  async #acceptTokens(
    tokens: Record<string, unknown>,
    authority: OidcLoginAuthority,
    issuer: string,
    loginTarget?: string,
    generation?: number,
  ): Promise<Record<string, unknown>> {
    const accessToken = requiredString(tokens.access_token, "access_token"),
      actualIssuer = requiredString(decodeJwtPayload(accessToken).iss, "iss");
    if (actualIssuer !== issuer)
      throw coded("oidc_issuer_mismatch", "The Keycloak token issuer does not match the selected center.");
    const store = this.#sessionStore(issuer, authority.realm),
      userResponse = await withBoundedLoginTransportRetry(() =>
        this.#fetchAuthority(
          authority,
          `${authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/userinfo`,
          { headers: { authorization: `Bearer ${accessToken}` } },
        ),
      );
    if (!userResponse.ok)
      throw coded("oidc_identity_rejected", `Keycloak userinfo returned HTTP ${userResponse.status}.`);
    const user = (await userResponse.json()) as Record<string, unknown>,
      subject = requiredString(user.sub, "sub"),
      personId = typeof user.harness_person_id === "string" ? user.harness_person_id : subject;
    const session = this.#issued(
      tokens,
      { subject, personId, ...(loginTarget ? { loginTarget } : {}) },
      authority,
      issuer,
    );
    this.#centers.write(loginTarget, { authority, issuer });
    if (generation === undefined) {
      await withSessionStoreLock(store, async () => {
        this.#writeSession(session, store);
        ++this.#sessionGeneration;
      });
    } else
      await this.serialize(async () => {
        // Serialize with renewal/logout; a late exchange must not replace the newer session.
        this.#assertLoginGeneration(generation);
        await withSessionStoreLock(store, async () => {
          this.#writeSession(session, store);
          ++this.#sessionGeneration;
        });
      });
    return { ok: true, authenticated: true, personId: session.personId, expiresAt: session.sessionExpiresAt };
  }

  /** `expiresAt` is the SSO deadline, or null when Keycloak decides offline validity on refresh. */
  async status(loginTarget?: string): Promise<Record<string, unknown>> {
    const { sessionStore } = await this.#centerIdentity(loginTarget),
      session = await this.#live(sessionStore);
    if (!session) return { ok: true, authenticated: false };
    for (const [key, request] of this.#deviceRequests)
      if (request.expiresAt <= this.#ports.now()) this.#deviceRequests.delete(key);
    return {
      ok: true,
      authenticated: true,
      personId: session.personId,
      expiresAt: session.sessionExpiresAt,
      deviceLoginRequests: [...this.#deviceRequests.values()].filter(
        (request) => request.personId === session.personId,
      ),
    };
  }

  /** Read the selected edge's public authority, independently of this daemon's signed-in session. */
  async bindingHealth(loginTarget: string): Promise<Record<string, unknown>> {
    const authority = await this.#loginAuthority(loginTarget),
      response = await this.#fetchAuthority(
        authority,
        `${authority.url}/realms/${encodeURIComponent(authority.realm)}`,
      );
    return {
      source: "fleet-center",
      mode: "external",
      ok: response.ok,
      ready: response.ok,
      url: authority.url,
      consoleUrl: keycloakConsoleUrl(authority.browserUrl ?? authority.url, authority.realm),
      realm: authority.realm,
      clientId: authority.clientId,
      status: response.status,
    };
  }

  /** Queued behind a renewal in flight, so a session that is being renewed stays signed out. */
  logout(loginTarget?: string): Promise<Record<string, unknown>> {
    ++this.#loginGeneration;
    ++this.#sessionGeneration;
    this.#pending = undefined;
    const device = this.#device;
    this.#device = undefined;
    return this.serialize(async () => {
      if (device) await this.#closeDeviceGateway(device);
      const { authority: targetAuthority, sessionStore } = await this.#centerIdentity(loginTarget);
      let session: StoredSession | undefined;
      await withSessionStoreLock(sessionStore, async () => {
        session = this.#session(sessionStore);
        sessionStore.delete();
        this.#removeSessionStore(sessionStore);
      });
      if (session) {
        const authority = session.authority ? await this.#authorityForSession(session) : targetAuthority,
          response = await this.#fetchAuthority(
            authority,
            `${authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/revoke`,
            {
              method: "POST",
              body: new URLSearchParams({
                ...clientFields(authority),
                token: session.refreshToken,
                token_type_hint: "refresh_token",
              }),
            },
          );
        if (!response.ok)
          throw coded(
            "oidc_logout_rejected",
            `Local session cleared; Keycloak revocation returned HTTP ${response.status}.`,
          );
      }
      if (device) await this.#reportDevice(device, false);
      return { ok: true, authenticated: false };
    });
  }

  async bootstrapStatus(): Promise<Record<string, unknown>> {
    return { ok: true, required: await this.#bootstrapRequired(await this.#centerToken()) };
  }

  /** Public metadata carried by new edge invitations; contains no secret or session token. */
  async interactiveAuthority(): Promise<{
    readonly url: string;
    readonly issuer?: string;
    readonly certificate?: string;
  }> {
    const authority = await this.#loginAuthority(),
      url = authority.browserUrl ?? authority.url;
    const systemTrusted = await this.#probeSystemTrust(url),
      certificate = systemTrusted ? undefined : this.#host.rootCaFromCertificateChain(authority.certificate ?? "");
    if (!systemTrusted && !certificate)
      throw coded(
        "oidc_login_trust_unavailable",
        "The login listener is not trusted by the system and its configured certificate chain has no usable root CA.",
      );
    return {
      url,
      issuer: issuerForAuthority(authority),
      ...(certificate ? { certificate } : {}),
    };
  }

  /** Whether a Keycloak authority exists at all; without one no request can ever authorize, so callers guide to ha bootstrap. */
  configured(): boolean {
    return existsSync(path.join(this.#rbacRoot, "config.json"));
  }

  /** Whether the daemon has the center service credential needed for ownership claims. */
  centerConfigured(): boolean {
    return this.configured() && existsSync(path.join(this.#rbacRoot, "center-client-secret"));
  }

  /**
   * Binds the signed-in person to a request. While Keycloak cannot be reached to renew the session
   * only a server-selected edge replica read may retain its unexpired session identity.
   * Every online caller still requires a usable access token.
   */
  async bind<T extends IdentityAuthenticationContext>(
    auth: T,
    loginTarget?: string,
    replicaRead = false,
    rejectedAccessToken?: string,
  ): Promise<T & IdentityAuthenticationContext> {
    if (auth.transportKind === "fleet-tls") {
      if (!auth.humanAccessToken)
        throw Object.assign(new Error("Sign in on this device before using Fleet."), {
          code: "authentication_required",
        });
      const config = this.#config();
      const runtime = this.#runtime();
      const bound = await verifyFleetHuman({
        auth,
        url: config.url,
        issuerUrl: config.listener ? managedRbacListenerUrl(config.listener) : config.url,
        realm: config.realm,
        clientId: "harness-center",
        expectedAzps: auth.fleetExpectedAzps,
        certificate: config.certificate,
        servername: config.servername,
        getClientSecret: () => this.#centerClientSecret(),
        getAdminAccessToken: () => this.#centerToken(),
        fetch: (input, init) => this.#fetchAuthority(config, input, init),
        now: this.#ports.now(),
        jwksVerifier: runtime.jwks,
        runtime,
      });
      const principal = bound.oidcPrincipal!;
      // A BFF's personal token supplies request authority, never device ownership.
      if (
        principal.azp !==
          `${identityFleetPrincipalPolicy.defaultValue.nodeClientPrefix}${auth.nodePrincipal?.nodeId}` ||
        principal.personId === auth.nodePrincipal?.personId
      )
        return bound;
      // Only rare device-ownership transfer mutates Keycloak state and enters the serialized queue.
      return this.serialize(async () => {
        const adminAccessToken = await this.#centerToken();
        const node = await principal.provider.readNode(adminAccessToken, auth.nodePrincipal!.nodeId);
        if (!node || node.state !== "active" || node.revocation !== "complete")
          throw coded("node_owner_unregistered", "The device is not active.");
        if (node.personId !== principal.personId)
          await principal.provider.transferNode(
            adminAccessToken,
            { ...node, personId: principal.personId, revision: node.revision + 1 },
            node.personId,
          );
        return { ...bound, nodePrincipal: { nodeId: node.nodeId, personId: principal.personId } };
      });
    }
    const { sessionUnavailable: _clearedUnavailable, ...restAuth } = auth,
      cleanAuth = restAuth as T,
      center = await this.#centerIdentity(loginTarget).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "oidc_center_required") return undefined;
        throw error;
      });
    if (!center) return cleanAuth;
    const { sessionStore } = center,
      generation = this.#sessionGeneration,
      { session, unavailable, rejected, expired } = await this.#use(sessionStore, rejectedAccessToken),
      sessionExpired =
        session !== undefined && session.sessionExpiresAt !== null && session.sessionExpiresAt <= this.#ports.now();
    if (replicaRead && (rejected || expired || sessionExpired)) return { ...cleanAuth, replicaReadDenied: true };
    if (generation !== this.#sessionGeneration || expired || sessionExpired) return cleanAuth;
    if (unavailable) {
      if (rejectedAccessToken !== undefined)
        throw Object.assign(
          coded("human_confirmation_required", "The center-rejected access token could not be renewed. Sign in again."),
          { cause: unavailable },
        );
      if (replicaRead && session)
        return {
          ...cleanAuth,
          replicaReadPrincipal: { personId: session.personId, sessionExpiresAt: session.sessionExpiresAt },
        };
      return { ...cleanAuth, sessionUnavailable: unavailable };
    }
    if (!session) {
      if (rejectedAccessToken !== undefined)
        throw coded(
          "human_confirmation_required",
          "The center-rejected access token could not be renewed. Sign in again.",
        );
      return cleanAuth;
    }
    const authority = await this.#authorityForSession(session),
      listenerIssuer = this.#configuredListenerIssuer(authority);
    return {
      ...cleanAuth,
      localSessionAccessToken: async () => {
        const current = await this.#live(sessionStore);
        if (
          !current ||
          generation !== this.#sessionGeneration ||
          current.personId !== session.personId ||
          current.subject !== session.subject
        )
          throw coded("authentication_required", "The originally bound Keycloak session has ended.");
        return current.accessToken;
      },
      oidcPrincipal: {
        provider: new KeycloakPolicyAdapter(
          {
            ...authority,
            ...(listenerIssuer ? { issuer: listenerIssuer } : {}),
            resourceServerClientId: "harness-center",
          },
          (input, init) => this.#fetchAuthority(authority, input, init),
          undefined,
          this.#runtime(),
        ),
        personId: session.personId,
        subject: session.subject,
        expiresAt: session.expiresAt,
        accessToken: session.accessToken,
        authority: {
          url: issuerForAuthority(authority),
          ...(listenerIssuer ? { issuer: listenerIssuer } : {}),
          ...(authority.certificate ? { certificate: authority.certificate } : {}),
          ...(authority.servername ? { servername: authority.servername } : {}),
        },
      },
    };
  }

  async bindReplica<T extends IdentityAuthenticationContext>(
    auth: T,
  ): Promise<(T & IdentityAuthenticationContext) | null> {
    if (auth.transportKind !== "fleet-tls" || !auth.nodePrincipal || !auth.humanAccessToken) return null;
    const config = this.#config(),
      runtime = this.#runtime(),
      provider = new KeycloakPolicyAdapter(
        { url: config.url, realm: config.realm, resourceServerClientId: "harness-center" },
        (input, init) => this.#fetchAuthority(config, input, init),
        (rejected) => this.#centerToken(rejected),
        runtime,
      );
    return verifyFleetReplica({
      auth,
      url: config.url,
      issuerUrl: config.listener ? managedRbacListenerUrl(config.listener) : config.url,
      realm: config.realm,
      clientId: "harness-center",
      getClientSecret: () => this.#centerClientSecret(),
      getAdminAccessToken: () => this.#centerToken(),
      fetch: (input, init) => this.#fetchAuthority(config, input, init),
      now: this.#ports.now(),
      jwksVerifier: runtime.jwks,
      readNode: async (nodeId) => provider.readNode(await this.#centerToken(), nodeId),
    });
  }

  /** Public metadata comes from the center; an edge never writes a second Keycloak configuration. */
  discovery(nodeId: string): OidcLoginAuthority | null {
    const config = this.#config(),
      url = config.listener ? managedRbacListenerUrl(config.listener) : config.url;
    if (new URL(url).protocol !== "https:") return null;
    const listenerCertificate = config.listener
      ? readRegularListenerCertificateIfPresent(config.listener.certificateFile)
      : undefined;
    return {
      url,
      realm: config.realm,
      clientId: `harness-node-${nodeId}`,
      ...(listenerCertificate !== undefined ? { certificate: listenerCertificate } : {}),
      servername: config.listener?.hostname ?? config.servername ?? new URL(url).hostname,
      browserUrl: config.listener ? managedRbacListenerUrl(config.listener) : url,
    };
  }

  async requireAccessManagement(loginTarget?: string, withinWriter = false): Promise<StoredSession> {
    const session = await this.requireSession(loginTarget, withinWriter),
      authority = await this.#authorityForSession(session),
      provider = new KeycloakPolicyAdapter(
        { ...authority, resourceServerClientId: "harness-center" },
        (input, init) => this.#fetchAuthority(authority, input, init),
        undefined,
        this.#runtime(),
      ),
      decision = await provider.authorize({
        userAccessToken: session.accessToken,
        action: "access-manage",
        resource: { kind: "fleet" },
      });
    if (decision.outcome !== "allowed")
      throw coded("authorization_denied", "Access management requires an access-manage grant on @fleet.");
    return session;
  }

  /** Device administration must observe external session revocation before using center Admin REST. */
  async requireSession(loginTarget?: string, withinWriter = false): Promise<StoredSession> {
    const { sessionStore } = await this.#centerIdentity(loginTarget),
      use = withinWriter ? await this.#useCurrent(sessionStore) : undefined,
      session = withinWriter ? use?.session : await this.#live(sessionStore);
    if (use?.unavailable) throw use.unavailable;
    if (!session) throw coded("authentication_required", "Sign in with Keycloak first.");
    const authority = await this.#authorityForSession(session),
      response = await this.#fetchAuthority(
        authority,
        `${authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/userinfo`,
        {
          headers: { authorization: `Bearer ${session.accessToken}` },
        },
      );
    if (!response.ok) throw coded("authentication_required", "This device session has ended; sign in again.");
    const identity = (await response.json()) as { sub?: string; harness_person_id?: string };
    if (identity.sub !== session.subject || identity.harness_person_id !== session.personId)
      throw coded("authentication_required", "This device session no longer identifies the signed-in person.");
    return session;
  }

  /**
   * The center's single write queue for Keycloak authorization state: first-administrator bootstrap, listener changes
   * and every policy-group or grant mutation run one at a time, each against the state the previous left.
   * Session renewals share it, so concurrent uses of one session renew it once.
   */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(operation);
    this.#writes = run.catch(consumeKnownError);
    return run;
  }

  /** D1: original-socket configuration is open until the first administrator exists. */
  configureAuthority<T>(
    operation: () => Promise<T>,
    loginTarget?: string,
    options?: { readonly authorizeOwnerRecovery?: () => Promise<boolean> },
  ): Promise<T> {
    return this.serialize(async () => {
      const configFile = path.join(this.#rbacRoot, "config.json"),
        configBefore = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined;
      if (options?.authorizeOwnerRecovery && (await options.authorizeOwnerRecovery()))
        return this.#finishAuthorityUpdate(operation, loginTarget, configFile, configBefore);
      if (existsSync(configFile) && !(await this.#bootstrapRequired(await this.#centerToken()))) {
        const sessionStore = this.configured() ? (await this.#centerIdentity(loginTarget)).sessionStore : undefined;
        if (!sessionStore) throw coded("authentication_required", "Sign in with the selected center first.");
        await this.requireAccessManagement(loginTarget, true);
      }
      return this.#finishAuthorityUpdate(operation, loginTarget, configFile, configBefore);
    });
  }

  async #finishAuthorityUpdate<T>(
    operation: () => Promise<T>,
    loginTarget: string | undefined,
    configFile: string,
    configBefore: string | undefined,
  ): Promise<T> {
    const targetKey = loginTarget ?? "";
    const result = await operation(),
      configAfter = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined;
    if (configAfter !== configBefore || this.#pendingAuthoritySyncTargets.has(targetKey)) {
      this.#centerTokenCache = undefined;
      this.#configCache = undefined;
      this.#clientSecretCache = undefined;
      this.#authorityRuntime?.clear();
      if (this.configured()) {
        try {
          await this.#centerIdentity(loginTarget, true);
        } catch (error) {
          this.#pendingAuthoritySyncTargets.add(targetKey);
          if (result !== null && typeof result === "object" && !Array.isArray(result)) {
            const code =
              typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
                ? error.code
                : "oidc_authority_sync_pending";
            return {
              ...result,
              authoritySync: {
                ok: false,
                pending: true,
                code,
                message: error instanceof Error ? error.message : String(error),
              },
            } as T;
          }
          throw error;
        }
      }
    }
    return result;
  }

  async #bootstrapRequired(token: string): Promise<boolean> {
    const { provider } = await this.center();
    for (const person of await provider.readPeople(token)) {
      const decision = await provider.authorizePerson({
        adminAccessToken: token,
        personId: person.personId,
        action: "access-manage",
        resource: { kind: "fleet" },
      });
      if (decision.outcome === "allowed") return false;
    }
    return true;
  }

  async center(rejectedAccessToken?: string): Promise<{
    readonly url: string;
    readonly issuer?: string;
    readonly accessToken: string;
    readonly certificate?: string;
    readonly servername?: string;
    readonly provider: import("@harness-anything/kernel").AuthorizationProvider;
  }> {
    const config = this.#config(),
      listenerIssuer = this.#configuredListenerIssuer(config);
    return {
      url: `${config.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(config.realm)}`,
      ...(listenerIssuer ? { issuer: listenerIssuer } : {}),
      ...(config.certificate ? { certificate: config.certificate } : {}),
      ...(config.servername ? { servername: config.servername } : {}),
      accessToken: await this.#centerToken(rejectedAccessToken),
      provider: new KeycloakPolicyAdapter(
        {
          ...authorityForIssuer(`${config.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(config.realm)}`),
          ...(listenerIssuer ? { issuer: listenerIssuer } : {}),
          resourceServerClientId: "harness-center",
        },
        (input, init) => this.#fetchAuthority(config, input, init),
        (rejected) => this.#centerToken(rejected),
        this.#runtime(),
      ),
    };
  }

  bootstrapAdmin(input: {
    readonly username: string;
    readonly email: string;
    readonly displayName: string;
    readonly password: string;
    readonly personId: string;
  }): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      const { sessionStore } = await this.#centerIdentity(),
        token = await this.#centerToken();
      if (!(await this.#bootstrapRequired(token)))
        throw coded("bootstrap_admin_closed", "The first Harness administrator already exists.");
      const { provider } = await this.center();
      await provider.syncBasePolicy(token);
      await provider.syncLoginClients(token);
      const userId = await this.#createUser(token, input, {
          password: input.password,
          temporaryPassword: false,
          requiredActions: [],
        }),
        groups = await provider.readPolicyGroups(token);
      await provider.writeGrant(
        token,
        { groupId: "admin", resource: "@fleet", userIds: [userId] },
        effectivePolicyGroupScopes(groups, "admin"),
      );
      await this.#removeBootstrapAdministrator(token, sessionStore);
      return { ok: true, created: true, personId: input.personId };
    });
  }

  invite(
    input: {
      readonly username: string;
      readonly email: string;
      readonly displayName: string;
      readonly personId: string;
    },
    withinWriter = false,
    loginTarget?: string,
  ): Promise<Record<string, unknown>> {
    const candidatePassword = this.#ports.randomBytes(temporaryPasswordBytes).toString("base64url");
    return withinWriter
      ? this.#invite(input, true, candidatePassword, loginTarget)
      : this.serialize(() => this.#invite(input, true, candidatePassword, loginTarget));
  }

  async #invite(
    input: {
      readonly username: string;
      readonly email: string;
      readonly displayName: string;
      readonly personId: string;
    },
    withinWriter: boolean,
    candidatePassword: string,
    loginTarget?: string,
  ): Promise<Record<string, unknown>> {
    await this.requireAccessManagement(loginTarget, withinWriter);
    const token = await this.#centerToken(),
      realm = (await this.#adminJson("GET", "", token)) as
        | { readonly smtpServer?: { readonly host?: unknown } }
        | undefined,
      smtpConfigured = typeof realm?.smtpServer?.host === "string" && realm.smtpServer.host.trim() !== "";
    if (smtpConfigured) {
      const userId = await this.#createUser(token, input, {
        requiredActions: ["VERIFY_EMAIL", "UPDATE_PASSWORD"],
      });
      try {
        await this.#adminJson("PUT", `/users/${encodeURIComponent(userId)}/execute-actions-email`, token, [
          "UPDATE_PASSWORD",
        ]);
      } catch (error) {
        await this.#deleteUser(token, userId).catch(consumeKnownError);
        throw error;
      }
      return { ok: true, invited: true, personId: input.personId };
    }
    await this.#createUser(token, input, {
      password: candidatePassword,
      temporaryPassword: true,
      requiredActions: ["UPDATE_PASSWORD"],
    });
    return { ok: true, invited: true, personId: input.personId, temporaryPassword: candidatePassword };
  }

  deleteInvitedUser(personId: string, withinWriter = false): Promise<void> {
    return withinWriter ? this.#deleteInvitedUser(personId) : this.serialize(() => this.#deleteInvitedUser(personId));
  }

  async #deleteInvitedUser(personId: string): Promise<void> {
    this.#runtime().revokePerson(personId, this.#ports.now());
    const { provider } = await this.center(),
      token = await this.#centerToken(),
      userId = await provider.findUserId(token, personId);
    if (userId) await this.#deleteUser(token, userId);
  }

  async #centerToken(rejectedAccessToken?: string): Promise<string> {
    const config = this.#config(),
      // The listener is the issuer Keycloak mints under; a listener change restarts Keycloak and makes
      // tokens from the previous issuer invalid, even though the loopback token endpoint is unchanged.
      issuer = config.listener ? managedRbacListenerUrl(config.listener) : config.url,
      secretFile = path.join(this.#rbacRoot, "center-client-secret");
    if (!existsSync(secretFile))
      throw coded("rbac_admin_unavailable", "Keycloak center credentials are not configured.");
    if (rejectedAccessToken !== undefined && this.#centerTokenCache?.accessToken === rejectedAccessToken)
      this.#centerTokenCache = undefined;
    const requestedAt = this.#ports.now(),
      cached = this.#centerTokenCache;
    if (
      cached &&
      cached.url === config.url &&
      cached.realm === config.realm &&
      cached.issuer === issuer &&
      cached.expiresAt > requestedAt
    )
      return cached.accessToken;
    const response = await this.#fetchAuthority(
      config,
      `${config.url}/realms/${encodeURIComponent(config.realm)}/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: "harness-center",
          client_secret: this.#centerClientSecret(),
        }),
      },
    ).catch((cause: unknown) => {
      throw (
        keycloakTlsFailure(cause) ??
        Object.assign(coded("daemon_error", "Keycloak could not be reached to acquire a center token."), {
          cause,
        })
      );
    });
    if (!response.ok)
      throw coded("rbac_admin_unavailable", `Keycloak service authentication returned HTTP ${response.status}.`);
    const payload = (await response.json()) as Record<string, unknown>,
      accessToken = requiredString(payload.access_token, "access_token"),
      expiresIn =
        typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) ? payload.expires_in : 0;
    if (expiresIn > 0)
      this.#centerTokenCache = {
        accessToken,
        // dec_B0B79908FE04BBA7766035765B/CH3: include acquisition time and clock skew.
        expiresAt: requestedAt + expiresIn * 1_000 - Math.min(renewalMarginMs, expiresIn * 100),
        url: config.url,
        realm: config.realm,
        issuer,
      };
    return accessToken;
  }

  async #createUser(
    token: string,
    input: {
      readonly username: string;
      readonly email: string;
      readonly displayName: string;
      readonly personId: string;
    },
    options: {
      readonly requiredActions?: readonly string[];
      readonly password?: string;
      readonly temporaryPassword?: boolean;
    } = {},
  ): Promise<string> {
    const [firstName, ...rest] = input.displayName.trim().split(/\s+/u),
      response = await this.#adminFetch("POST", "/users", token, {
        username: input.username,
        email: input.email,
        firstName,
        lastName: rest.join(" "),
        enabled: true,
        emailVerified: false,
        attributes: { harness_person_id: [input.personId] },
        requiredActions: options.requiredActions ?? [],
        ...(options.password !== undefined
          ? {
              credentials: [
                { type: "password", value: options.password, temporary: Boolean(options.temporaryPassword) },
              ],
            }
          : {}),
      });
    if (!response.ok)
      throw coded("account_create_rejected", `Keycloak user creation returned HTTP ${response.status}.`);
    const location = response.headers.get("location"),
      userId = location?.split("/").pop();
    if (!userId) throw coded("account_create_rejected", "Keycloak user creation omitted the user location.");
    return userId;
  }

  async #deleteUser(token: string, userId: string): Promise<void> {
    await this.#adminJson("DELETE", `/users/${encodeURIComponent(userId)}`, token, undefined, true);
  }

  async #removeBootstrapAdministrator(token: string, sessionStore: OidcSessionStorePort): Promise<void> {
    const users = await this.#adminJson("GET", "/users?username=harness-bootstrap&exact=true", token);
    if (!Array.isArray(users)) return;
    for (const user of users) {
      if (user && typeof user === "object" && typeof (user as Record<string, unknown>).id === "string")
        await this.#adminJson(
          "DELETE",
          `/users/${encodeURIComponent(String((user as Record<string, unknown>).id))}`,
          token,
        );
    }
    sessionStore.retireBootstrap();
  }

  async #adminJson(
    method: string,
    suffix: string,
    token: string,
    body?: unknown,
    allowNotFound: boolean = identityAdminNotFoundPolicy.defaultValue.allowNotFoundByDefault,
  ): Promise<unknown> {
    const response = await this.#adminFetch(method, suffix, token, body);
    if (allowNotFound && response.status === identityAdminNotFoundPolicy.defaultValue.toleratedStatus) return undefined;
    if (!response.ok) throw coded("keycloak_admin_rejected", `Keycloak Admin REST returned HTTP ${response.status}.`);
    if (response.status === 204 || response.headers.get("content-length") === "0") return undefined;
    const text = await response.text();
    return text === "" ? undefined : JSON.parse(text);
  }

  #adminFetch(method: string, suffix: string, token: string, body?: unknown): Promise<Response> {
    const config = this.#config();
    return this.#fetchAuthority(config, `${config.url}/admin/realms/${encodeURIComponent(config.realm)}${suffix}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  #runtime(): KeycloakAuthorityRuntime {
    const secretFile = path.join(this.#rbacRoot, "center-client-secret");
    const signingSecret = existsSync(secretFile) ? this.#centerClientSecret() : undefined;
    if (!this.#authorityRuntime || this.#authorityRuntimeSecret !== signingSecret) {
      this.#authorityRuntime?.clear();
      this.#authorityRuntimeSecret = signingSecret;
      this.#authorityRuntime = new KeycloakAuthorityRuntime({
        ...(signingSecret ? { signingSecret } : {}),
      });
    }
    return this.#authorityRuntime;
  }

  #centerClientSecret(): string {
    const file = path.join(this.#rbacRoot, "center-client-secret");
    const stat = statSync(file, { bigint: true });
    if (
      this.#clientSecretCache &&
      this.#clientSecretCache.mtimeNs === stat.mtimeNs &&
      this.#clientSecretCache.ctimeNs === stat.ctimeNs &&
      this.#clientSecretCache.size === stat.size &&
      this.#clientSecretCache.ino === stat.ino
    )
      return this.#clientSecretCache.value;
    const value = readFileSync(file, "utf8").trim();
    this.#clientSecretCache = {
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
      ino: stat.ino,
      value,
    };
    return value;
  }

  #configuredListenerIssuer(authority: Pick<OidcLoginAuthority, "url" | "realm">): string | undefined {
    const file = path.join(this.#rbacRoot, "config.json");
    if (!existsSync(file)) return undefined;
    const config = this.#config();
    if (
      !config.listener ||
      config.url.replace(/\/$/u, "") !== authority.url.replace(/\/$/u, "") ||
      config.realm !== authority.realm
    )
      return undefined;
    return `${managedRbacListenerUrl(config.listener).replace(/\/$/u, "")}/realms/${encodeURIComponent(config.realm)}`;
  }

  #config(): RbacConfig {
    const file = path.join(this.#rbacRoot, "config.json");
    if (!existsSync(file)) throw coded("rbac_not_configured", "Run ha bootstrap before signing in.");
    const stat = statSync(file, { bigint: true });
    if (
      this.#configCache &&
      this.#configCache.mtimeNs === stat.mtimeNs &&
      this.#configCache.ctimeNs === stat.ctimeNs &&
      this.#configCache.size === stat.size &&
      this.#configCache.ino === stat.ino
    )
      return this.#configCache.value;
    const value = JSON.parse(readFileSync(file, "utf8")) as RbacConfig;
    this.#configCache = {
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
      ino: stat.ino,
      value,
    };
    return value;
  }

  async #loginAuthority(target?: string): Promise<OidcLoginAuthority> {
    if (target && this.#ports.loginAuthority) return this.#ports.loginAuthority(target);
    const edge = target ? this.#host.readFleetEdgeConfig(target) : null;
    if (edge) {
      const authority = await this.#host.readFleetLoginAuthorityClient({
        resetSession: false,
        hostname: edge.host,
        port: edge.port,
        ca: readFileSync(edge.caPath),
        servername: edge.servername,
        spkiSha256: edge.spkiSha256,
        nodeId: edge.nodeId,
        credential: edge.credential,
      });
      return {
        ...applyEdgeLoginOverlay(authority, edge),
        clientSecret: edge.credential,
      };
    }
    const config = this.#config();
    if (config.mode === "builtin" || !config.url || !config.realm || URL.parse(config.url)?.protocol === "builtin:")
      throw coded("oidc_center_required", "Select a repository connected to a center before signing in.");
    const listenerCertificate = config.listener
      ? readRegularListenerCertificateIfPresent(config.listener.certificateFile)
      : undefined;
    return {
      url: config.url,
      realm: config.realm,
      clientId: "harness-gui",
      ...(config.certificate ? { certificate: config.certificate } : {}),
      ...(config.servername ? { servername: config.servername } : {}),
      ...(config.listener ? { browserUrl: managedRbacListenerUrl(config.listener) } : {}),
      ...(listenerCertificate !== undefined ? { certificate: listenerCertificate } : {}),
    };
  }

  async #centerIdentity(
    target?: string,
    refreshAuthority = false,
    authorityOverride?: OidcLoginAuthority,
  ): Promise<{
    readonly authority: OidcLoginAuthority;
    readonly issuer: string;
    readonly sessionStore: OidcSessionStorePort;
  }> {
    const targetKey = target ?? "",
      mustRefreshAuthority = refreshAuthority || this.#pendingAuthoritySyncTargets.has(targetKey),
      selected = mustRefreshAuthority ? undefined : this.#centers.read(target);
    if (selected) return { ...selected, sessionStore: this.#sessionStore(selected.issuer, selected.authority.realm) };
    const authority = authorityOverride ?? (await this.#loginAuthority(target)),
      issuer = await this.#issuer(authority);
    this.#centers.write(target, { authority, issuer });
    this.#pendingAuthoritySyncTargets.delete(targetKey);
    return { authority, issuer, sessionStore: this.#sessionStore(issuer, authority.realm) };
  }

  async #issuer(authority: OidcLoginAuthority): Promise<string> {
    for (const url of [authority.url, authority.browserUrl ?? authority.url]) {
      const protocol = URL.parse(url)?.protocol;
      if (protocol !== "http:" && protocol !== "https:")
        throw coded("oidc_authority_invalid", "The OIDC authority must use an HTTP or HTTPS URL.");
    }
    const response = await this.#fetchAuthority(
      authority,
      `${authority.url}/realms/${encodeURIComponent(authority.realm)}/.well-known/openid-configuration`,
    );
    if (!response.ok) throw coded("oidc_discovery_unavailable", `Keycloak discovery returned HTTP ${response.status}.`);
    return requiredString(((await response.json()) as Record<string, unknown>).issuer, "issuer");
  }

  #sessionStore(issuer: string, realm: string): OidcSessionStorePort {
    const store = this.#ports.sessionStore(issuer, realm);
    this.#sessionStoreKeys.set(store, `${issuer}\u0000${realm}`);
    return store;
  }

  async #authorityForSession(session: StoredSession): Promise<OidcLoginAuthority> {
    const authority = session.authority as KeycloakStoredAuthority | undefined;
    if (authority) {
      const parsed = authority.realm
        ? { url: authority.url, realm: authority.realm, clientId: authority.clientId ?? "harness-center" }
        : authorityForIssuer(authority.url);
      const resolved: OidcLoginAuthority = {
        ...parsed,
        ...(authority.clientId ? { clientId: authority.clientId } : {}),
        ...(authority.clientSecret ? { clientSecret: authority.clientSecret } : {}),
        ...(authority.certificate ? { certificate: authority.certificate } : {}),
        ...(authority.servername ? { servername: authority.servername } : {}),
      };
      const edge = session.loginTarget ? this.#host.readFleetEdgeConfig(session.loginTarget) : null;
      const edgeLoginUrl = edge?.loginUrl ? URL.parse(edge.loginUrl) : null;
      if (edge && edgeLoginUrl && (edgeLoginUrl.protocol === "http:" || edgeLoginUrl.protocol === "https:")) {
        const issuerHost = URL.parse(session.issuer)?.hostname.toLowerCase();
        const edgeHost = (edge.loginServername ?? edgeLoginUrl.hostname).toLowerCase();
        if (issuerHost && edgeHost && issuerHost === edgeHost) return applyEdgeLoginOverlay(resolved, edge);
      }
      return resolved;
    }
    return this.#loginAuthority(session.loginTarget);
  }

  async #fetchAuthority(
    authority: Pick<OidcLoginAuthority, "url" | "realm" | "certificate" | "servername">,
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    const ca = authority.certificate ?? this.#defaultCaCertificates(),
      controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs),
      signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    timer.unref?.();
    try {
      return await this.#fetchWithCa(ca, input, { ...init, signal }, authority.servername);
    } finally {
      clearTimeout(timer);
    }
  }

  #defaultCaCertificates(): readonly string[] {
    return this.#ports.defaultCaCertificates?.() ?? this.#host.systemCaCertificates();
  }

  async #probeSystemTrust(url: string): Promise<boolean> {
    return this.#host.probeSystemCaTrust(this.#ports.fetch, this.#defaultCaCertificates(), url);
  }

  #fetchWithCa(
    ca: string | readonly string[],
    input: string | URL | Request,
    init?: RequestInit,
    servername?: string,
  ): Promise<Response> {
    return this.#host.fetchWithTlsCa(this.#ports.fetch, ca, input, init, servername).catch((error: unknown) => {
      throw keycloakTlsFailure(error) ?? error;
    });
  }

  /** The signed-in session holding a usable access token; fails when Keycloak could not be asked to renew it. */
  async #live(sessionStore: OidcSessionStorePort): Promise<StoredSession | undefined> {
    const { session, unavailable } = await this.#use(sessionStore);
    if (unavailable) throw unavailable;
    return session;
  }

  /** A use near or past the access token's end, or matching a center-rejected token, renews the session first. */
  #use(sessionStore: OidcSessionStorePort, rejectedAccessToken?: string): Promise<SessionUse> {
    if (this.#backgroundRenewalFailure) return Promise.reject(this.#backgroundRenewalFailure.error);
    const session = this.#session(sessionStore);
    if (!session) return Promise.resolve({ session });
    this.#sessionStores.set(
      this.#sessionStoreKeys.get(sessionStore) ?? `${session.issuer}\u0000${authorityForIssuer(session.issuer).realm}`,
      sessionStore,
    );
    this.#scheduleBackgroundRenewal();
    if (!this.#needsRenewal(session, rejectedAccessToken)) return Promise.resolve({ session });
    const inFlight = this.#renewal;
    if (inFlight && inFlight.issuer === session.issuer && inFlight.refreshToken === session.refreshToken)
      return inFlight.promise;
    const promise = this.serialize(async () => {
      // Uses that queued behind a renewal find the session it wrote and do not renew again.
      return this.#useCurrent(sessionStore, rejectedAccessToken);
    });
    this.#renewal = { issuer: session.issuer, refreshToken: session.refreshToken, promise };
    const clear = (): void => {
      if (this.#renewal?.promise === promise) this.#renewal = undefined;
    };
    void promise.then(clear, clear);
    return promise;
  }

  async #useCurrent(sessionStore: OidcSessionStorePort, rejectedAccessToken?: string): Promise<SessionUse> {
    return withSessionStoreLock(sessionStore, async () => {
      const current = this.#session(sessionStore);
      return current && this.#needsRenewal(current, rejectedAccessToken)
        ? this.#renew(current, sessionStore)
        : { session: current };
    });
  }

  #needsRenewal(session: StoredSession, rejectedAccessToken?: string): boolean {
    return this.#lapsing(session) || (rejectedAccessToken !== undefined && session.accessToken === rejectedAccessToken);
  }

  #scheduleBackgroundRenewal(): void {
    if (this.#closed || this.#renewalTimer !== undefined) return;
    this.#renewalTimer = setInterval(() => {
      const renewal = Promise.all(
        [...this.#sessionStores.values()].map((store) => {
          if (this.#closed || this.#backgroundRenewalFailure) return Promise.resolve();
          const session = this.#session(store);
          if (!session) {
            this.#removeSessionStore(store);
            return Promise.resolve();
          }
          if (!this.#lapsing(session)) return Promise.resolve();
          return this.#use(store).then(
            () => undefined,
            (error: unknown) => {
              this.#backgroundRenewalFailure = { error };
            },
          );
        }),
      ).then(() => undefined);
      this.#backgroundRenewals.add(renewal);
      void renewal
        .finally(() => this.#backgroundRenewals.delete(renewal))
        .catch((error: unknown) => {
          this.#backgroundRenewalFailure = { error };
        });
    }, this.#renewalPollMs);
    this.#renewalTimer.unref?.();
  }

  #removeSessionStore(sessionStore: OidcSessionStorePort): void {
    const key = this.#sessionStoreKeys.get(sessionStore);
    if (key !== undefined) this.#sessionStores.delete(key);
    if (this.#sessionStores.size === 0 && this.#renewalTimer !== undefined) {
      clearInterval(this.#renewalTimer);
      this.#renewalTimer = undefined;
    }
  }

  #lapsing(session: StoredSession): boolean {
    const storedAuthority = session.authority as KeycloakStoredAuthority | undefined;
    const hasNodeClient =
      session.sessionExpiresAt === null && storedAuthority?.clientId?.startsWith("harness-node-") === true;
    const hasLegacyNodeAuthority =
      session.sessionExpiresAt === null &&
      storedAuthority?.clientId === undefined &&
      session.loginTarget !== undefined &&
      Boolean(this.#host.readFleetEdgeConfig(session.loginTarget));
    const baseMarginMs = hasNodeClient || hasLegacyNodeAuthority ? nodeRenewalMarginMs : renewalMarginMs;
    const lifespanMs = session.accessTokenLifespanMs;
    const marginMs =
      hasNodeClient && typeof lifespanMs === "number" && Number.isFinite(lifespanMs) && lifespanMs > 0
        ? Math.min(
            baseMarginMs,
            Math.max(Math.min(renewalMarginMs, Math.floor(lifespanMs / 2)), Math.floor(lifespanMs / 3)),
          )
        : baseMarginMs;
    return session.expiresAt - this.#ports.now() <= marginMs;
  }

  /** One refresh grant runs at a time; only an explicit invalid_grant with unchanged disk state ends the session. */
  async #renew(
    session: StoredSession,
    sessionStore: OidcSessionStorePort,
    allowAdoptedRetry = true,
  ): Promise<SessionUse> {
    const generation = this.#sessionGeneration,
      edge = session.loginTarget ? this.#host.readFleetEdgeConfig(session.loginTarget) : null,
      storedAuthority = session.authority as KeycloakStoredAuthority | undefined,
      baseAuthority = await this.#authorityForSession(session),
      authority: OidcLoginAuthority =
        edge &&
        storedAuthority &&
        (storedAuthority.clientId === undefined || storedAuthority.clientId.startsWith("harness-node-"))
          ? { ...baseAuthority, clientId: `harness-node-${edge.nodeId}`, clientSecret: edge.credential }
          : storedAuthority?.clientId
            ? baseAuthority
            : await this.#loginAuthority(session.loginTarget),
      response = await this.#fetchAuthority(
        authority,
        `${authority.url}/realms/${encodeURIComponent(authority.realm)}/protocol/openid-connect/token`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            ...clientFields(authority),
            refresh_token: session.refreshToken,
          }),
        },
      ).catch((error: unknown) => {
        const tlsFailure = keycloakTlsFailure(error);
        if (tlsFailure) throw tlsFailure;
        return unavailable("Keycloak could not be reached to renew the session.", error);
      });
    if (generation !== this.#sessionGeneration) return { session: undefined };
    if (response instanceof Error)
      return {
        session:
          session.sessionExpiresAt === null || session.sessionExpiresAt > this.#ports.now() ? session : undefined,
        unavailable: response,
        ...(session.sessionExpiresAt !== null && session.sessionExpiresAt <= this.#ports.now()
          ? { expired: true }
          : {}),
      };
    if (response.status === 400) {
      const rejection = (await response.json()) as { readonly error?: unknown };
      if (rejection.error === "invalid_grant") {
        // Under single-use refresh tokens (revoke_refresh_token=true), a sibling process may have
        // rotated and persisted a newer refresh token while this request was in flight. Re-read
        // before deleting so a concurrent renewal adopts the sibling's session instead of wiping it.
        const latest = this.#session(sessionStore);
        if (
          latest &&
          latest.issuer === session.issuer &&
          latest.subject === session.subject &&
          latest.personId === session.personId &&
          latest.refreshToken !== session.refreshToken
        ) {
          if (!this.#lapsing(latest)) return { session: latest };
          return allowAdoptedRetry ? this.#renew(latest, sessionStore, false) : { session: latest };
        }
        sessionStore.delete();
        this.#removeSessionStore(sessionStore);
        return { session: undefined, rejected: true };
      }
      return {
        session: undefined,
        unavailable: unavailable(`Keycloak session renewal returned HTTP ${response.status}.`),
      };
    }
    if (!response.ok)
      return {
        session: undefined,
        unavailable: unavailable(`Keycloak session renewal returned HTTP ${response.status}.`),
      };
    const tokens = (await response.json()) as Record<string, unknown>;
    if (generation !== this.#sessionGeneration) return { session: undefined };
    const accessToken = requiredString(tokens.access_token, "access_token");
    if (requiredString(decodeJwtPayload(accessToken).iss, "iss") !== session.issuer)
      throw coded("oidc_issuer_mismatch", "The renewed token issuer does not match the selected center.");
    if (session.sessionExpiresAt !== null && session.sessionExpiresAt <= this.#ports.now()) {
      const latest = this.#session(sessionStore);
      if (
        latest &&
        latest.issuer === session.issuer &&
        latest.subject === session.subject &&
        latest.personId === session.personId &&
        latest.refreshToken !== session.refreshToken &&
        (latest.sessionExpiresAt === null || latest.sessionExpiresAt > this.#ports.now())
      )
        return { session: latest };
      sessionStore.delete();
      this.#removeSessionStore(sessionStore);
      return { session: undefined };
    }
    const renewed = this.#issued(tokens, session, authority, session.issuer);
    this.#writeSession(renewed, sessionStore);
    return { session: renewed };
  }

  #issued(
    tokens: Record<string, unknown>,
    identity: { readonly subject: string; readonly personId: string; readonly loginTarget?: string },
    authority: OidcLoginAuthority,
    issuer: string,
  ): StoredSession {
    const accessToken = requiredString(tokens.access_token, "access_token"),
      now = this.#ports.now(),
      accessTokenLifespanMs = requiredNumber(tokens.expires_in, "expires_in") * 1_000,
      exp = decodeJwtPayload(accessToken).exp;
    if (
      exp !== undefined &&
      (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0 || !Number.isFinite(exp * 1_000))
    )
      throw coded("oidc_access_token_exp_invalid", "The access token has no valid exp claim.");
    const expiresAt =
      exp === undefined
        ? now + accessTokenLifespanMs - this.#clockSkewMarginMs(accessTokenLifespanMs)
        : Math.min(now + accessTokenLifespanMs, exp * 1_000 - this.#clockSkewMarginMs(exp * 1_000 - now));
    return {
      schema: "harness-oidc-session/v3",
      issuer,
      accessToken,
      refreshToken: requiredString(tokens.refresh_token, "refresh_token"),
      subject: identity.subject,
      personId: identity.personId,
      expiresAt,
      accessTokenLifespanMs,
      sessionExpiresAt:
        typeof tokens.scope === "string" && tokens.scope.split(" ").includes("offline_access")
          ? null
          : now + requiredNumber(tokens.refresh_expires_in, "refresh_expires_in") * 1_000,
      roles: realmRoles(decodeJwtPayload(accessToken)),
      ...(identity.loginTarget ? { loginTarget: identity.loginTarget } : {}),
      authority: {
        url: issuerForAuthority(authority),
        clientId: authority.clientId,
        ...(authority.clientSecret ? { clientSecret: authority.clientSecret } : {}),
        ...(authority.certificate ? { certificate: authority.certificate } : {}),
        ...(authority.servername ? { servername: authority.servername } : {}),
      } as StoredSession["authority"],
    };
  }

  #clockSkewMarginMs(lifespanMs: number): number {
    return Math.max(1_000, Math.min(renewalMarginMs, Math.floor(lifespanMs / 10)));
  }

  #session(sessionStore: OidcSessionStorePort): StoredSession | undefined {
    const value = sessionStore.read();
    return value === undefined ? undefined : (JSON.parse(value) as StoredSession);
  }
  #writeSession(session: StoredSession, sessionStore: OidcSessionStorePort): void {
    sessionStore.write(`${JSON.stringify(session)}\n`);
    this.#sessionStores.set(
      this.#sessionStoreKeys.get(sessionStore) ?? `${session.issuer}\u0000${authorityForIssuer(session.issuer).realm}`,
      sessionStore,
    );
    this.#scheduleBackgroundRenewal();
  }
}

function applyEdgeLoginOverlay(authority: OidcLoginAuthority, edge: KeycloakEdgeLogin): OidcLoginAuthority {
  return {
    ...authority,
    ...(edge.loginUrl ? { url: edge.loginUrl.replace(/\/$/u, "") } : {}),
    ...(edge.loginServername ? { servername: edge.loginServername } : {}),
    ...(edge.loginBrowserUrl ? { browserUrl: edge.loginBrowserUrl } : {}),
    ...(edge.loginCertificate ? { certificate: edge.loginCertificate } : {}),
  };
}

function deviceVerificationUri(authority: OidcLoginAuthority, fallback: string, userCode: string): string {
  if (!authority.browserUrl) return fallback;
  const url = new URL(
    `realms/${encodeURIComponent(authority.realm)}/device`,
    `${authority.browserUrl.replace(/\/$/u, "")}/`,
  );
  url.searchParams.set("user_code", userCode);
  return url.toString();
}

/**
 * The one code a transient Keycloak transport failure carries. Starting device authorization and
 * polling it are the same unreachable-authority failure, so both use this mapping instead of each
 * inventing an answer. Returns whether the caught value was that failure; callers rethrow it as-is.
 */
function tagDeviceTransportFailure(error: unknown): boolean {
  if (!transientTransportFailure(error)) return false;
  (error as Error & { code?: string }).code = "oidc_device_transport_unavailable";
  return true;
}

const normalizedTransportErrors = new WeakSet<object>();

/** Normalizes both undici fetch TypeErrors and direct node:tls socket resets with clear retry diagnostics. */
function normalizeDeviceTransportFailure(error: unknown): unknown {
  const transportCode = extractTransientTransportCode(error);
  if (transportCode === undefined) return error;
  const count =
    typeof error === "object" && error !== null && "loginTransportAttempts" in error
      ? (error as { readonly loginTransportAttempts?: unknown }).loginTransportAttempts
      : undefined;
  const countNote = typeof count === "number" && count > 1 ? ` after ${count} attempts` : "";
  if (error instanceof TypeError) {
    (error as TypeError & { code?: string }).code = "oidc_device_transport_unavailable";
    if (countNote && !normalizedTransportErrors.has(error)) {
      normalizedTransportErrors.add(error);
      error.message = `Keycloak device login transport failed${countNote} (${transportCode}): ${error.message}`;
    }
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const normalized = coded(
    "oidc_device_transport_unavailable",
    `Keycloak device login transport failed${countNote} (${transportCode}): ${detail}. ` +
      "Check network connectivity and retry `ha bootstrap --operation login`.",
  ) as Error & { cause?: unknown };
  normalized.cause = error;
  return normalized;
}
