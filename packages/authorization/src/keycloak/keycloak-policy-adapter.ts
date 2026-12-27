import { keycloakTlsFailure } from "./keycloak-tls-error.ts";
import type * as AuthorizationReceipt from "@harness-anything/kernel/internal/domain/receipt-frame.ts";
import {
  assertAcyclicPolicyGroups,
  decodeAuthorizationResource,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  encodeAuthorizationResource,
  validatePolicyGroupScopes,
  type AuthorizationResource,
  type PolicyGroup,
} from "@harness-anything/kernel/internal/domain/policy-groups.ts";
import { policyActionDeclarations } from "@harness-anything/kernel/internal/domain/action-declaration.ts";
import { registeredArtifactActionPolicyActions } from "@harness-anything/kernel/internal/domain/artifact-action-declarations.ts";
import { baseEntityPolicyActions } from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import type * as AccessStatus from "@harness-anything/kernel/internal/domain/access-status.ts";
import {
  managedClientScopePolicy,
  managedAuthorizationSettingsPolicy,
  identityAdapterContractPolicy,
  identityAdminNotFoundPolicy,
} from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import {
  issueRuntimeExecutionCredential,
  authenticateRuntimeExecutionCredential,
  readRuntimeExecutionPrincipal,
  revokeRuntimeExecutionCredential,
  pruneExpiredExecutionClients,
} from "./keycloak-execution-credential.ts";
import { sessionLifetimeBounds, readSessionLifetime, writeSessionLifetime } from "./keycloak-session-lifetime.ts";
import type {
  AuthorizationDecisionPort,
  AuthorizationIdentityDirectoryPort,
  AuthorizationNodeCredentialPort,
  AuthorizationPolicyAdministrationPort,
  PruneExpiredExecutionClientsOptions,
  PruneExpiredExecutionClientsReceipt,
  RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";
import { keycloakLoginAttributes, keycloakLoginMappers } from "./keycloak-login-client.ts";
import { KeycloakAuthorityRuntime } from "./authority-runtime.ts";
import { BoundedTtlCache, tokenDigest } from "./bounded-cache.ts";
import { isCompactJws } from "./local-jwks-verifier.ts";
import type { ExecutionFenceSnapshot } from "./execution-capability-token.ts";

export interface KeycloakPolicyAdapterConfig {
  readonly url: string;
  readonly realm: string;
  readonly resourceServerClientId: string;
  /** External realm issuer when managed Keycloak mints tokens under a TLS listener distinct from loopback `url`. */
  readonly issuer?: string;
  /** Audit hook for the one-time legacy realm-role migration. */
  readonly onLegacyRoleMigration?: (receipt: KeycloakLegacyRoleMigrationReceipt) => void | Promise<void>;
}

export interface KeycloakPolicySyncReceipt {
  readonly scopeCount: number;
  readonly groupCount: number;
}

export interface KeycloakPermissionDecision {
  readonly outcome: AuthorizationReceipt.AuthorizationDecision["outcome"];
  readonly reasonCode: "keycloak_allowed" | "keycloak_denied" | "unknown_scope" | "keycloak_unavailable";
  readonly resource: string;
  readonly scope: string;
}

export interface KeycloakPolicyGroup extends PolicyGroup {
  readonly displayName: string;
}

/** One `(policy group, resource)` grant and the Keycloak users holding it. */
export interface KeycloakGrant {
  readonly groupId: string;
  readonly resource: string;
  readonly userIds: readonly string[];
}

export interface KeycloakLegacyRoleMigrationReceipt {
  readonly schema: "harness-access-receipt/v1";
  readonly operationId: string;
  readonly operation: "legacy-role-migration";
  readonly actor: "system";
  readonly authority: "keycloak";
  readonly phase: "settled";
  readonly outcome: AccessStatus.LegacyRoleMigrationOutcome;
  readonly source: "legacy-access-admin-role";
  readonly legacyRole: "access-admin";
  readonly personId?: string;
  readonly userId: string;
  readonly groupId: "admin";
  readonly resource: "@fleet";
  readonly grantOutcome: AccessStatus.LegacyRoleGrantOutcome;
  readonly failureCode?: "missing_harness_person_id";
  readonly recordedAt: string;
}

/** One fleet node: a confidential Keycloak client whose single owner attribute names the person it acts for. */
export interface KeycloakNode {
  readonly nodeId: string;
  readonly personId: string;
  readonly systemName: string;
  readonly displayName: string;
  readonly platform: string;
  readonly registeredAt: string;
  readonly state: AccessStatus.AuthorizationNodeState;
  readonly revision: number;
  readonly revocation: "complete" | "pending";
}

type NodeRegistration = Pick<KeycloakNode, "nodeId" | "personId"> &
  Partial<Pick<KeycloakNode, "systemName" | "displayName" | "platform" | "registeredAt">>;

type FetchPort = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type NodeClient = {
  readonly id: string;
  readonly clientId: string;
  readonly attributes?: Readonly<Record<string, string>>;
};
type KeycloakRole = {
  readonly id: string;
  readonly name: string;
  readonly clientRole?: boolean;
  readonly containerId?: string;
};
type NamedRepresentation = { readonly id?: unknown; readonly name?: unknown };
type ClientScopeRepresentation = {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly protocol?: unknown;
  readonly attributes?: Readonly<Record<string, unknown>>;
};
type RoleRepresentation = KeycloakRole & {
  readonly description?: string;
  readonly attributes?: Readonly<Record<string, readonly string[]>>;
};

// Keycloak keeps policies and permissions in one name space, so the two halves of a grant differ by prefix.
const grantUsersPrefix = "grant-users:",
  grantPermissionPrefix = "grant:",
  personAttribute = "harness_person_id",
  nodeClientPrefix = "harness-node-",
  nodeAccessTokenLifespan = "3600",
  consentClientScopeName = "consent",
  consentClientScopeProtocol = "openid-connect",
  consentClientScopeAttributes = Object.freeze({
    "include.in.token.scope": "true",
    "display.on.consent.screen": "false",
  }),
  customGroupAttribute = "harness_policy_group",
  groupScopesAttribute = "harness_scopes";

/** The scope grammar every compiled Artifact kind projects (the registry may be process-local). */
const artifactActionScopePattern = /^entity-kind\/KND-[0-9a-f]{32}\/(?:import|update|archive|delete)$/u;

interface BoundedDirectoryNamespace {
  clientUuid?: string;
  readonly userIds: BoundedTtlCache<string, string>;
  readonly resourceIds: BoundedTtlCache<string, string>;
  artifactScopes: readonly string[];
}

/**
 * Bounded directory-UUID lookup cache scoped strictly to caller-provided custom fetch ports
 * (`dec_B0B79908FE04BBA7766035765B/CH2`). Never keyed on global `fetch`, and never stores
 * JWKS, UMA decisions, token validity, or capability keys (all strictly instance-owned).
 */
const customFetchDirectoryCaches = new WeakMap<FetchPort, Map<string, BoundedDirectoryNamespace>>();
const DIRECTORY_NAMESPACE_TTL_MS = 5 * 60_000;
const DIRECTORY_USER_IDS_MAX = 2_048;
const DIRECTORY_RESOURCE_IDS_MAX = 4_096;

function directoryNamespaceFor(
  config: KeycloakPolicyAdapterConfig,
  fetchPort: FetchPort,
  explicitRuntime: KeycloakAuthorityRuntime | undefined,
  runtime: KeycloakAuthorityRuntime,
): BoundedDirectoryNamespace {
  if (explicitRuntime !== undefined || fetchPort === globalThis.fetch) return runtime;
  const key = `${config.url}\0${config.realm}\0${config.resourceServerClientId}`;
  let byConfig = customFetchDirectoryCaches.get(fetchPort);
  if (!byConfig) {
    byConfig = new Map();
    customFetchDirectoryCaches.set(fetchPort, byConfig);
  }
  let namespace = byConfig.get(key);
  if (!namespace) {
    namespace = {
      userIds: new BoundedTtlCache({ max: DIRECTORY_USER_IDS_MAX, defaultTtlMs: DIRECTORY_NAMESPACE_TTL_MS }),
      resourceIds: new BoundedTtlCache({ max: DIRECTORY_RESOURCE_IDS_MAX, defaultTtlMs: DIRECTORY_NAMESPACE_TTL_MS }),
      artifactScopes: [],
    };
    byConfig.set(key, namespace);
  }
  return namespace;
}

class KeycloakConsentScopeRollbackError extends AggregateError {
  readonly code?: unknown;

  constructor(primaryError: unknown, rollbackError: unknown) {
    const primaryMessage = primaryError instanceof Error ? primaryError.message : String(primaryError);
    const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
    super(
      [primaryError, rollbackError],
      `${primaryMessage} (optional consent rollback also failed: ${rollbackMessage})`,
      { cause: primaryError },
    );
    if (typeof primaryError === "object" && primaryError !== null && "code" in primaryError) {
      this.code = (primaryError as { readonly code?: unknown }).code;
    }
  }
}

export class KeycloakPolicyAdapter
  implements
    AuthorizationPolicyAdministrationPort,
    AuthorizationIdentityDirectoryPort,
    AuthorizationNodeCredentialPort,
    AuthorizationDecisionPort
{
  readonly credentialCapabilities = Object.freeze({ changeOwn: true, resetOthers: true });
  issueExecutionCredential(token: string, principal: RuntimeExecutionPrincipal): Promise<string> {
    return issueRuntimeExecutionCredential(
      {
        ...this.#config,
        accessToken: token,
        provider: this,
        runtime: this.#runtime,
        request: (path, init, allowNotFound) => this.#request(token, path, init, allowNotFound),
      },
      principal,
    );
  }
  authenticateExecutionCredential(
    token: string,
    credential: string,
    options?: { readonly nowMs?: number; readonly currentFence?: ExecutionFenceSnapshot },
  ): Promise<RuntimeExecutionPrincipal> {
    return authenticateRuntimeExecutionCredential(
      {
        ...this.#config,
        accessToken: token,
        provider: this,
        runtime: this.#runtime,
        request: (path, init, allowNotFound) => this.#request(token, path, init, allowNotFound),
      },
      credential,
      options,
    );
  }
  readExecutionPrincipal(
    token: string,
    dispatchId: string,
    options?: {
      readonly hostSettlement?: boolean;
      readonly hostSettlementFallback?: RuntimeExecutionPrincipal;
      readonly nowMs?: number;
    },
  ): Promise<RuntimeExecutionPrincipal> {
    return readRuntimeExecutionPrincipal(
      {
        ...this.#config,
        accessToken: token,
        provider: this,
        runtime: this.#runtime,
        request: (path, init, allowNotFound) => this.#request(token, path, init, allowNotFound),
      },
      dispatchId,
      options,
    );
  }
  revokeExecutionCredential(token: string, dispatchId: string, options?: { readonly nowMs?: number }): Promise<void> {
    return revokeRuntimeExecutionCredential(
      {
        ...this.#config,
        accessToken: token,
        provider: this,
        runtime: this.#runtime,
        request: (path, init, allowNotFound) => this.#request(token, path, init, allowNotFound),
      },
      dispatchId,
      options,
    );
  }
  policyEpoch(): number {
    return this.#runtime.revocations.currentPolicyEpoch();
  }
  bumpPolicyEpoch(): number {
    this.#runtime.invalidatePolicyCaches();
    return this.#runtime.revocations.currentPolicyEpoch();
  }
  pruneExpiredExecutionClients(
    token: string,
    options?: PruneExpiredExecutionClientsOptions,
  ): Promise<PruneExpiredExecutionClientsReceipt> {
    return pruneExpiredExecutionClients(
      {
        request: (path, init, allowNotFound) => this.#request(token, path, init, allowNotFound),
      },
      options,
    );
  }
  readonly sessionLifetimeBounds = sessionLifetimeBounds;
  readSessionLifetime(token: string): Promise<number> {
    return readSessionLifetime({ ...this.#config, accessToken: token }, this.#fetch);
  }
  writeSessionLifetime(token: string, seconds: number): Promise<void> {
    return writeSessionLifetime({ ...this.#config, accessToken: token }, seconds, this.#fetch);
  }
  readonly policyRef = `keycloak-policy@${identityAdapterContractPolicy.defaultValue}`;
  readonly authority = "keycloak";
  readonly deniedReasonCode = "keycloak_denied";
  withFetchPort(fetchPort: FetchPort): KeycloakPolicyAdapter {
    return new KeycloakPolicyAdapter(
      this.#config,
      fetchPort,
      this.#refreshAdminAccessToken,
      this.#runtime,
      this.#directory,
    );
  }
  readonly #config: KeycloakPolicyAdapterConfig;
  readonly #fetch: FetchPort;
  readonly #runtime: KeycloakAuthorityRuntime;
  readonly #directory: BoundedDirectoryNamespace;
  /** Declared scopes plus the <kind>/<action> scopes compiled Artifact kinds projected at runtime. */
  get #knownScopes(): ReadonlySet<string> {
    return new Set([
      ...policyActionDeclarations().map((item) => item.policyAction),
      ...baseEntityPolicyActions,
      ...registeredArtifactActionPolicyActions(),
      ...this.#artifactScopes(),
    ]);
  }

  /**
   * Artifact kind scopes are compiled in the writer process, while this adapter may run in the
   * daemon process. Accept the declared `<entity-kind>/<action>` grammar and leave the actual
   * per-kind grant to Keycloak; arbitrary unknown scopes still fail closed.
   */
  #scopeKnown(scope: string): boolean {
    return this.#knownScopes.has(scope) || artifactActionScopePattern.test(scope);
  }

  #artifactScopes(): readonly string[] {
    return this.#directory.artifactScopes;
  }

  #baseGroups(): ReturnType<typeof deriveBasePolicyGroups> {
    return deriveBasePolicyGroups(undefined, this.#artifactScopes());
  }
  readonly #refreshAdminAccessToken?: (rejectedAccessToken: string) => Promise<string>;
  #refreshedAdminAccessToken: string | undefined;

  constructor(
    config: KeycloakPolicyAdapterConfig,
    fetchPort: FetchPort = fetch,
    refreshAdminAccessToken?: (rejectedAccessToken: string) => Promise<string>,
    runtime?: KeycloakAuthorityRuntime,
    directory?: BoundedDirectoryNamespace,
  ) {
    this.#refreshAdminAccessToken = refreshAdminAccessToken;
    this.#config = config;
    this.#runtime = runtime ?? new KeycloakAuthorityRuntime();
    this.#directory = directory ?? directoryNamespaceFor(config, fetchPort, runtime, this.#runtime);
    // Authorization runs inside the repository write queue, so a Keycloak peer that accepts but
    // never answers must release that queue within the same 10s bound runtime credentials use.
    this.#fetch = async (input, init) => {
      const controller = new AbortController(),
        timer = setTimeout(() => controller.abort(), 10_000),
        signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
      try {
        return await fetchPort(input, { ...init, signal });
      } catch (error) {
        throw keycloakTlsFailure(error) ?? error;
      } finally {
        clearTimeout(timer);
      }
    };
  }

  async syncBasePolicy(
    adminAccessToken: string,
    extraScopes: readonly string[] = [],
  ): Promise<KeycloakPolicySyncReceipt> {
    this.#directory.artifactScopes = Object.freeze([...extraScopes].sort());
    const groups = this.#baseGroups();
    assertAcyclicPolicyGroups(groups);
    const clientUuid = await this.#clientUuid(adminAccessToken),
      scopesPath = `/clients/${clientUuid}/authz/resource-server/scope`,
      rolesPath = `/clients/${clientUuid}/roles`,
      scopeByName = await this.#collection(adminAccessToken, scopesPath),
      roleByName = await this.#collection(adminAccessToken, rolesPath);
    for (const scope of [...this.#knownScopes].sort())
      await this.#ensure(adminAccessToken, scopesPath, scopeByName, scope, {
        name: scope,
      });
    for (const group of groups)
      await this.#ensure(adminAccessToken, rolesPath, roleByName, group.id, {
        name: group.id,
        description: `Harness Base policy group ${group.id}; generated from ActionDeclaration policyTier.`,
      });
    for (const group of groups) {
      const role = roleByName.get(group.id);
      if (!role) throw new Error(`Keycloak did not return generated Base role ${group.id}.`);
      const composites = group.composites.map((name) => roleByName.get(name));
      if (composites.some((item) => item === undefined)) throw new Error(`Keycloak Base role composite is missing.`);
      if (composites.length)
        await this.#request(
          adminAccessToken,
          `/clients/${clientUuid}/roles/${encodeURIComponent(role.name)}/composites`,
          {
            method: "POST",
            body: JSON.stringify(composites),
          },
        );
    }
    // Keycloak drops user attributes its profile does not declare; grants address people by this one.
    const profile = await this.#json<{ readonly attributes?: readonly { readonly name?: string }[] }>(
      adminAccessToken,
      "/users/profile",
    );
    if (!profile.attributes?.some((attribute) => attribute.name === personAttribute))
      await this.#request(adminAccessToken, "/users/profile", {
        method: "PUT",
        body: JSON.stringify({
          ...profile,
          attributes: [
            ...(profile.attributes ?? []),
            { name: personAttribute, permissions: { view: ["admin"], edit: ["admin"] }, multivalued: false },
          ],
        }),
      });
    // A policy group grants nothing by itself: every permission is bound to the resource it was granted on.
    await this.materializeGrants(adminAccessToken);
    return Object.freeze({ scopeCount: this.#knownScopes.size, groupCount: groups.length });
  }

  validatePolicyGroups(groups: readonly PolicyGroup[]): void {
    const scope = validatePolicyGroupScopes(groups, (scope) => this.#scopeKnown(scope));
    if (scope !== null) throw new Error(`Unknown Keycloak action scope ${scope}.`);
  }

  /** Align existing managed login clients as part of the same realm synchronization. */
  async syncLoginClients(adminAccessToken: string): Promise<void> {
    const consentScopeId = await this.#ensureConsentClientScope(adminAccessToken);
    for (const client of await this.#pages<NodeClient>(adminAccessToken, "/clients", "")) {
      if (client.clientId !== "harness-gui" && !client.clientId.startsWith(nodeClientPrefix)) continue;
      const current = await this.#json<Record<string, unknown>>(adminAccessToken, `/clients/${client.id}`);
      const isNodeClient = client.clientId.startsWith(nodeClientPrefix);
      // Migrate the existing registry at its write boundary; business readers only consume device records.
      const deviceRecord = isNodeClient
        ? client.attributes?.harness_device
          ? (JSON.parse(client.attributes.harness_device) as KeycloakNode)
          : {
              ...newDevice({
                nodeId: client.clientId.slice(nodeClientPrefix.length),
                personId: client.attributes![personAttribute]!,
              }),
              state: current.enabled === false ? ("paused" as const) : ("active" as const),
            }
        : undefined;
      const device = isNodeClient ? (client.attributes?.harness_device ?? JSON.stringify(deviceRecord)) : undefined;
      await this.#request(adminAccessToken, `/clients/${client.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...current,
          standardFlowEnabled: true,
          directAccessGrantsEnabled: false,
          serviceAccountsEnabled: isNodeClient,
          ...(isNodeClient ? { fullScopeAllowed: managedClientScopePolicy.defaultValue.fullScopeAllowed } : {}),
          redirectUris: ["http://127.0.0.1/*"],
          attributes: {
            ...client.attributes,
            ...(isNodeClient ? { "access.token.lifespan": nodeAccessTokenLifespan } : {}),
            ...keycloakLoginAttributes,
            ...(device ? { harness_device: device } : {}),
          },
          protocolMappers: keycloakLoginMappers(this.#config.resourceServerClientId),
        }),
      });
      const activeClient = isNodeClient
        ? current.enabled !== false && deviceRecord !== undefined && isActiveNode(deviceRecord)
        : current.enabled !== false;
      await this.#syncManagedClientConsentScope(adminAccessToken, client.id, activeClient, consentScopeId);
    }
    await this.#migrateLegacyAccessAdminRole(adminAccessToken);
  }

  /** Expand-then-contract migration for centers upgraded from the pre-policy-admin release. */
  async #migrateLegacyAccessAdminRole(adminAccessToken: string): Promise<void> {
    const rolePath = "/roles/access-admin";
    const role = await this.#request(adminAccessToken, rolePath, {}, true);
    if (role.status === 404) return;
    const migratedUsers = await this.#pages<{ readonly id: string }>(adminAccessToken, `${rolePath}/users`);
    const grants = await this.readGrants(adminAccessToken),
      current = grants.find((grant) => grant.groupId === "admin" && grant.resource === "@fleet"),
      holders = new Set(current?.userIds ?? []),
      scopes = effectivePolicyGroupScopes(this.#baseGroups(), "admin");
    let unresolvedUsers = false;
    for (const legacyUser of migratedUsers) {
      const user = await this.#json<{
          readonly id?: string;
          readonly attributes?: Readonly<Record<string, readonly string[]>>;
        }>(adminAccessToken, `/users/${encodeURIComponent(legacyUser.id)}`),
        personId = user.attributes?.[personAttribute]?.[0];
      if (typeof personId !== "string" || personId.length === 0) {
        unresolvedUsers = true;
        await this.#config.onLegacyRoleMigration?.({
          schema: "harness-access-receipt/v1",
          operationId: `legacy-access-admin-migration:${legacyUser.id}`,
          operation: "legacy-role-migration",
          actor: "system",
          authority: "keycloak",
          phase: "settled",
          outcome: "failed",
          source: "legacy-access-admin-role",
          legacyRole: "access-admin",
          userId: legacyUser.id,
          groupId: "admin",
          resource: "@fleet",
          grantOutcome: "skipped",
          failureCode: "missing_harness_person_id",
          recordedAt: new Date().toISOString(),
        });
        continue;
      }
      const alreadyGranted = holders.has(legacyUser.id);
      if (!alreadyGranted) {
        await this.writeGrant(
          adminAccessToken,
          { groupId: "admin", resource: "@fleet", userIds: [...holders, legacyUser.id] },
          scopes,
        );
        holders.add(legacyUser.id);
      }
      await this.#config.onLegacyRoleMigration?.({
        schema: "harness-access-receipt/v1",
        operationId: `legacy-access-admin-migration:${legacyUser.id}`,
        operation: "legacy-role-migration",
        actor: "system",
        authority: "keycloak",
        phase: "settled",
        outcome: "applied",
        source: "legacy-access-admin-role",
        legacyRole: "access-admin",
        personId,
        userId: legacyUser.id,
        groupId: "admin",
        resource: "@fleet",
        grantOutcome: alreadyGranted ? "already_present" : "written",
        recordedAt: new Date().toISOString(),
      });
    }
    // After 2027-02-01, remove this migration branch; successful migrations delete the role here.
    if (!unresolvedUsers) await this.#request(adminAccessToken, rolePath, { method: "DELETE" });
  }

  /** Base groups come from ActionDeclaration; custom groups are the client roles carrying the group marker. */
  async readPolicyGroups(adminAccessToken: string): Promise<readonly KeycloakPolicyGroup[]> {
    const clientUuid = await this.#clientUuid(adminAccessToken),
      rolesPath = `/clients/${clientUuid}/roles`,
      custom: KeycloakPolicyGroup[] = [];
    for (const role of await this.#pages<RoleRepresentation>(
      adminAccessToken,
      rolesPath,
      "briefRepresentation=false",
    )) {
      if (role.attributes?.[customGroupAttribute]?.[0] !== "custom") continue;
      const composites = await this.#json<readonly RoleRepresentation[]>(
        adminAccessToken,
        `${rolesPath}/${encodeURIComponent(role.name)}/composites`,
      );
      custom.push(
        Object.freeze({
          id: role.name,
          base: false,
          displayName: role.description ?? role.name,
          scopes: Object.freeze([...(role.attributes[groupScopesAttribute] ?? [])].sort()),
          composites: Object.freeze(
            composites
              .filter((item) => item.clientRole === true && item.containerId === clientUuid)
              .map((item) => item.name)
              .sort(),
          ),
        }),
      );
    }
    return Object.freeze([
      ...this.#baseGroups().map((group) => Object.freeze({ ...group, displayName: group.id })),
      ...custom.sort((left, right) => left.id.localeCompare(right.id)),
    ]);
  }

  async writePolicyGroup(
    adminAccessToken: string,
    group: KeycloakPolicyGroup,
    current: KeycloakPolicyGroup | undefined,
  ): Promise<void> {
    const clientUuid = await this.#clientUuid(adminAccessToken),
      rolesPath = `/clients/${clientUuid}/roles`,
      rolePath = `${rolesPath}/${encodeURIComponent(group.id)}`,
      body = JSON.stringify({
        name: group.id,
        description: group.displayName,
        attributes: { [customGroupAttribute]: ["custom"], [groupScopesAttribute]: group.scopes },
      });
    await this.#request(
      adminAccessToken,
      current ? rolePath : rolesPath,
      current ? { method: "PUT", body } : { method: "POST", body },
    );
    const composite = (name: string) => this.#json<RoleRepresentation>(adminAccessToken, `${rolesPath}/${name}`),
      added = group.composites.filter((name) => !current?.composites.includes(name)),
      removed = (current?.composites ?? []).filter((name) => !group.composites.includes(name));
    if (added.length)
      await this.#request(adminAccessToken, `${rolePath}/composites`, {
        method: "POST",
        body: JSON.stringify(await Promise.all(added.map(composite))),
      });
    if (removed.length)
      await this.#request(adminAccessToken, `${rolePath}/composites`, {
        method: "DELETE",
        body: JSON.stringify(await Promise.all(removed.map(composite))),
      });
    this.#runtime.invalidatePolicyCaches();
  }

  async deletePolicyGroup(adminAccessToken: string, groupId: string): Promise<void> {
    const clientUuid = await this.#clientUuid(adminAccessToken);
    await this.#request(adminAccessToken, `/clients/${clientUuid}/roles/${encodeURIComponent(groupId)}`, {
      method: "DELETE",
    });
    this.#runtime.invalidatePolicyCaches();
  }

  async readGrants(adminAccessToken: string): Promise<readonly KeycloakGrant[]> {
    const clientUuid = await this.#clientUuid(adminAccessToken),
      policies = await this.#pages<{ readonly name: string; readonly users?: readonly string[] }>(
        adminAccessToken,
        `/clients/${clientUuid}/authz/resource-server/policy/user`,
      );
    return Object.freeze(
      policies
        .filter((policy) => policy.name.startsWith(grantUsersPrefix))
        .map((policy) => {
          const [groupId, ...resource] = policy.name.slice(grantUsersPrefix.length).split(":");
          return Object.freeze({
            groupId: groupId!,
            resource: resource.join(":"),
            userIds: Object.freeze([...(policy.users ?? [])].sort()),
          });
        }),
    );
  }

  /**
   * Writes one grant as a user policy plus a scope permission bound to exactly that resource. The
   * permission carries the group's expanded action scopes, so Keycloak evaluates one action on one resource.
   */
  async writeGrant(adminAccessToken: string, grant: KeycloakGrant, scopes: readonly string[]): Promise<void> {
    const clientUuid = await this.#clientUuid(adminAccessToken),
      server = `/clients/${clientUuid}/authz/resource-server`,
      suffix = `${grant.groupId}:${grant.resource}`,
      policy = await this.#named(adminAccessToken, server, `${grantUsersPrefix}${suffix}`),
      permission = await this.#named(adminAccessToken, server, `${grantPermissionPrefix}${suffix}`),
      send = (path: string, method: string, body?: unknown) =>
        this.#request(adminAccessToken, `${server}${path}`, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    // A grant nobody holds, or one whose group expands to no action, leaves no permission behind.
    if (permission && (grant.userIds.length === 0 || scopes.length === 0))
      await send(`/permission/scope/${permission.id}`, "DELETE");
    if (grant.userIds.length === 0) {
      if (policy) await send(`/policy/user/${policy.id}`, "DELETE");
      this.#runtime.invalidatePolicyCaches();
      return;
    }
    const policyBody = {
      name: `${grantUsersPrefix}${suffix}`,
      logic: managedAuthorizationSettingsPolicy.defaultValue.userPolicyLogic,
      users: grant.userIds,
    };
    let policyId = policy?.id;
    if (policyId) await send(`/policy/user/${policyId}`, "PUT", { ...policyBody, id: policyId });
    else policyId = requiredId(await (await send("/policy/user", "POST", policyBody)).json(), suffix);
    if (scopes.length === 0) return;
    const resourceBody = {
        name: grant.resource,
        type: `harness:${decodeAuthorizationResource(grant.resource).kind}`,
        ownerManagedAccess: false,
        scopes: [...this.#knownScopes].sort().map((name) => ({ name })),
      },
      resources = await this.#json<readonly { readonly _id: string; readonly name: string }[]>(
        adminAccessToken,
        `${server}/resource?name=${encodeURIComponent(grant.resource)}&exactName=true`,
      );
    let resourceId = resources.find((item) => item.name === grant.resource)?._id;
    if (resourceId) await send(`/resource/${resourceId}`, "PUT", { ...resourceBody, _id: resourceId });
    else resourceId = requiredId(await (await send("/resource", "POST", resourceBody)).json(), grant.resource, "_id");
    const permissionBody = {
      name: `${grantPermissionPrefix}${suffix}`,
      resources: [resourceId],
      scopes,
      policies: [policyId],
      decisionStrategy: managedAuthorizationSettingsPolicy.defaultValue.decisionStrategy,
    };
    if (permission) await send(`/permission/scope/${permission.id}`, "PUT", { ...permissionBody, id: permission.id });
    else await send("/permission/scope", "POST", permissionBody);
    this.#runtime.invalidatePolicyCaches();
  }

  /** Claim a never-seen repository at the center and grant its creator admin access. */
  async claimRepositoryOwner(adminAccessToken: string, repoId: string, personId: string): Promise<void> {
    const clientUuid = await this.#clientUuid(adminAccessToken),
      rolesPath = `/clients/${clientUuid}/roles`,
      server = `/clients/${clientUuid}/authz/resource-server`,
      claimName = `harness-repo-owner-${repoId}`,
      resources = await this.#json<readonly { readonly _id: string; readonly name: string }[]>(
        adminAccessToken,
        `${server}/resource?name=${encodeURIComponent(repoId)}&exactName=true`,
      );
    const userId = await this.findUserId(adminAccessToken, personId);
    if (!userId)
      throw Object.assign(new Error(`No Keycloak account carries Harness person ${personId}.`), {
        code: "access_person_unknown",
      });
    if (resources.some((item) => item.name === repoId)) {
      const existingResource = resources.find((item) => item.name === repoId)!;
      this.#directory.resourceIds.set(repoId, existingResource._id);
      const permission = await this.authorizePerson({
        adminAccessToken,
        personId,
        action: "repository-read",
        resource: { kind: "repository", repoId },
      });
      if (permission.outcome === "allowed") return;
      throw Object.assign(new Error(`Repository ${repoId} already has an authorization resource.`), {
        code: "repository_already_claimed",
      });
    }
    try {
      await this.#request(adminAccessToken, rolesPath, {
        method: "POST",
        body: JSON.stringify({
          name: claimName,
          description: `Repository ownership claim for ${repoId}`,
          attributes: { harness_repository_id: [repoId], harness_owner_person_id: [personId] },
        }),
      });
    } catch (error) {
      if ((error as { readonly status?: unknown }).status !== 409) throw error;
      throw Object.assign(new Error(`Repository ${repoId} is already claimed by the center.`), {
        code: "repository_already_claimed",
      });
    }
    await this.writeGrant(
      adminAccessToken,
      { groupId: "admin", resource: repoId, userIds: [userId] },
      effectivePolicyGroupScopes(this.#baseGroups(), "admin"),
    );
  }

  /** Re-expands stored grants after a group or the declared action set changed. */
  async materializeGrants(adminAccessToken: string, groupIds?: ReadonlySet<string>): Promise<void> {
    const grants = (await this.readGrants(adminAccessToken)).filter((grant) => groupIds?.has(grant.groupId) ?? true);
    if (grants.length === 0) return;
    const groups = await this.readPolicyGroups(adminAccessToken);
    for (const grant of grants)
      await this.writeGrant(
        adminAccessToken,
        grant,
        groups.some((group) => group.id === grant.groupId) ? effectivePolicyGroupScopes(groups, grant.groupId) : [],
      );
  }

  /** The accounts a grant can name: Keycloak users carrying a Harness person id. */
  async readPeople(
    adminAccessToken: string,
  ): Promise<readonly { readonly userId: string; readonly personId: string; readonly username: string }[]> {
    const users = await this.#pages<{
      readonly id: string;
      readonly username?: string;
      readonly attributes?: Readonly<Record<string, readonly string[]>>;
    }>(adminAccessToken, "/users");
    return users
      .flatMap((user) => {
        const personId = user.attributes?.[personAttribute]?.[0];
        return personId ? [{ userId: user.id, personId, username: user.username ?? personId }] : [];
      })
      .sort((left, right) => left.personId.localeCompare(right.personId));
  }

  async findUserId(adminAccessToken: string, personId: string): Promise<string | undefined> {
    const users = await this.#json<readonly { readonly id?: unknown }[]>(
      adminAccessToken,
      `/users?q=${encodeURIComponent(`${personAttribute}:${personId}`)}&exact=true`,
    );
    return users.length === 1 && typeof users[0]!.id === "string" ? users[0]!.id : undefined;
  }

  async writePasswordCredential(adminAccessToken: string, personId: string, password: string): Promise<void> {
    if (password.length === 0)
      throw Object.assign(new Error("A password cannot be empty."), { code: "password_invalid" });
    const userId = await this.findUserId(adminAccessToken, personId);
    if (!userId)
      throw Object.assign(new Error(`No unique identity carries Harness person ${personId}.`), {
        code: "access_person_unknown",
      });
    await this.#request(adminAccessToken, `/users/${encodeURIComponent(userId)}/reset-password`, {
      method: "PUT",
      body: JSON.stringify({ type: "password", value: password, temporary: false }),
    });
  }

  async readPersonTeams(adminAccessToken: string, personId: string): Promise<readonly string[]> {
    const userId = await this.#cachedUserId(adminAccessToken, personId);
    if (!userId) throw new Error(`Keycloak has no unique user for ${personId}.`);
    let groups: readonly NamedRepresentation[];
    try {
      groups = await this.#pages<NamedRepresentation>(adminAccessToken, `/users/${encodeURIComponent(userId)}/groups`);
    } catch (error) {
      if (staleIdentifierResponse(error)) this.#directory.userIds.delete(personId);
      throw error;
    }
    return groups.map((group) => requiredId(group, "work team"));
  }

  async readTeam(adminAccessToken: string, teamId: string): Promise<{ readonly id: string; readonly name: string }> {
    const group = await this.#json<NamedRepresentation>(adminAccessToken, `/groups/${encodeURIComponent(teamId)}`);
    if (typeof group.name !== "string") throw new Error("Keycloak work team name is missing.");
    return { id: requiredId(group, "work team"), name: group.name };
  }

  async readTeams(adminAccessToken: string): Promise<readonly { readonly id: string; readonly name: string }[]> {
    const groups = await this.#pages<NamedRepresentation>(adminAccessToken, "/groups", "briefRepresentation=true");
    return groups.map((group) => {
      if (typeof group.name !== "string") throw new Error("Keycloak work team name is missing.");
      return { id: requiredId(group, "work team"), name: group.name };
    });
  }

  async readTeamMembers(adminAccessToken: string, teamId: string): Promise<readonly string[]> {
    const members = await this.#pages<{ readonly id: string }>(
      adminAccessToken,
      `/groups/${encodeURIComponent(teamId)}/members`,
    );
    return members.map((member) => member.id).sort();
  }

  async createTeam(adminAccessToken: string, name: string): Promise<void> {
    await this.#request(adminAccessToken, "/groups", { method: "POST", body: JSON.stringify({ name }) });
  }

  async updateTeam(adminAccessToken: string, teamId: string, name: string): Promise<void> {
    await this.#request(adminAccessToken, `/groups/${encodeURIComponent(teamId)}`, {
      method: "PUT",
      body: JSON.stringify({ name }),
    });
  }

  async deleteTeam(adminAccessToken: string, teamId: string): Promise<void> {
    await this.#request(adminAccessToken, `/groups/${encodeURIComponent(teamId)}`, { method: "DELETE" });
  }

  async setTeamMember(adminAccessToken: string, teamId: string, userId: string, held: boolean): Promise<void> {
    await this.#request(adminAccessToken, `/users/${encodeURIComponent(userId)}/groups/${encodeURIComponent(teamId)}`, {
      method: held ? "PUT" : "DELETE",
    });
  }

  async readNodes(adminAccessToken: string): Promise<readonly KeycloakNode[]> {
    const clients = await this.#pages<NodeClient>(
      adminAccessToken,
      "/clients",
      `clientId=${encodeURIComponent(nodeClientPrefix)}&search=true`,
    );
    return Object.freeze(
      clients
        .filter((client) => client.clientId.startsWith(nodeClientPrefix))
        .map(nodeOf)
        .sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
    );
  }

  async readNode(adminAccessToken: string, nodeId: string): Promise<KeycloakNode | undefined> {
    const client = await this.#nodeClient(adminAccessToken, nodeId);
    return client && nodeOf(client);
  }

  /** Repairs an interrupted consent promotion, but never grants consent to a paused or tombstone node. */
  async ensureManagedNodeConsentScope(adminAccessToken: string, nodeId: string): Promise<void> {
    const client = await this.#nodeClient(adminAccessToken, nodeId);
    if (!client) return;
    const node = nodeOf(client);
    if (!isActiveNode(node)) return;
    const consentScopeId = await this.#ensureConsentClientScope(adminAccessToken);
    await this.#syncManagedClientConsentScope(adminAccessToken, client.id, true, consentScopeId);
  }

  /**
   * Creates the node's client in one POST carrying the machine credential and default client scopes
   * the center minted for it, so no post-write read or scope bind can fail after the client exists.
   */
  async createNode(adminAccessToken: string, registration: NodeRegistration, secret: string): Promise<void> {
    await this.#ensureConsentClientScope(adminAccessToken);
    const [realmDefaultScopes, realmOptionalScopes] = await Promise.all([
      this.#json<readonly ClientScopeRepresentation[]>(adminAccessToken, "/default-default-client-scopes"),
      this.#json<readonly ClientScopeRepresentation[]>(adminAccessToken, "/default-optional-client-scopes"),
    ]);
    const defaultClientScopes = [
      ...new Set([
        ...realmDefaultScopes
          .map((scope) => scope.name)
          .filter((name): name is string => typeof name === "string" && name.length > 0),
        consentClientScopeName,
      ]),
    ];
    const optionalClientScopes = realmOptionalScopes
      .map((scope) => scope.name)
      .filter((name): name is string => typeof name === "string" && name.length > 0 && name !== consentClientScopeName);
    const node = newDevice(registration);
    await this.#request(adminAccessToken, "/clients", {
      method: "POST",
      body: JSON.stringify({
        ...nodeClientBody(this.#config, node),
        secret,
        defaultClientScopes,
        optionalClientScopes,
      }),
    });
  }

  /** The center's serialized device write updates owner and device metadata together. */
  async writeNode(adminAccessToken: string, node: KeycloakNode): Promise<void> {
    const current = await this.#nodeClient(adminAccessToken, node.nodeId);
    if (!current) throw new Error(`Keycloak has no client for node ${node.nodeId}; it was removed.`);
    if (node.revocation === "pending") {
      // Disable admission first so a failed scope detach still blocks the device and remains visibly pending.
      await this.#request(adminAccessToken, `/clients/${current.id}`, {
        method: "PUT",
        body: JSON.stringify(nodeClientBody(this.#config, node)),
      });
      await this.#syncManagedClientConsentScope(adminAccessToken, current.id, false);
      return;
    }
    // Sync scope before publishing the completed node revision so a scope failure never advances
    // the observable revision/state past what reconcile verifies.
    await this.#syncManagedClientConsentScope(adminAccessToken, current.id, isActiveNode(node));
    await this.#request(adminAccessToken, `/clients/${current.id}`, {
      method: "PUT",
      body: JSON.stringify(nodeClientBody(this.#config, node)),
    });
    if (!isActiveNode(node)) this.#runtime.revokeNode(node.nodeId);
    else this.#runtime.jwks.evictNode(node.nodeId);
  }

  /** Rotate an existing node secret while preserving its owner and registration metadata. */
  async rotateNodeCredential(adminAccessToken: string, node: KeycloakNode, secret: string): Promise<void> {
    const current = await this.#nodeClient(adminAccessToken, node.nodeId);
    if (!current) throw new Error(`Keycloak has no client for node ${node.nodeId}; it was removed.`);
    await this.#request(adminAccessToken, `/clients/${current.id}`, {
      method: "PUT",
      body: JSON.stringify({ ...nodeClientBody(this.#config, node), secret }),
    });
  }

  /** Keep a disabled tombstone: removing a device never makes its id available for registration. */
  async deleteNode(adminAccessToken: string, nodeId: string): Promise<void> {
    const current = await this.#nodeClient(adminAccessToken, nodeId);
    if (!current) {
      // A slot can outlive its registry client. Reserve that retired id with a disabled tombstone,
      // so removing orphaned transport state cannot make the old identity registerable again.
      const tombstone = { ...newDevice({ nodeId, personId: "" }), state: "removed" as const };
      await this.#request(adminAccessToken, "/clients", {
        method: "POST",
        body: JSON.stringify(nodeClientBody(this.#config, tombstone)),
      });
      return;
    }
    await this.revokeNode(adminAccessToken, { ...nodeOf(current), state: "removed" });
  }

  /** Disable admission before revoking consent; a failed revoke remains visibly pending. */
  async revokeNode(adminAccessToken: string, node: KeycloakNode): Promise<void> {
    await this.revokeNodes(adminAccessToken, [node]);
  }

  /** Change the device owner once, then revoke the previous owner's offline consent. */
  async transferNode(adminAccessToken: string, node: KeycloakNode, previousPersonId: string): Promise<void> {
    this.#runtime.revokeNode(node.nodeId);
    await this.revokeNodeConsent(adminAccessToken, node.nodeId, previousPersonId);
    await this.writeNode(adminAccessToken, node);
  }

  async revokeNodes(adminAccessToken: string, nodes: readonly KeycloakNode[]): Promise<void> {
    for (const node of nodes) this.#runtime.revokeNode(node.nodeId);
    const pending = nodes.map((node) => ({ ...node, revision: node.revision + 1, revocation: "pending" as const }));
    for (const node of pending) await this.writeNode(adminAccessToken, node);
    for (const node of pending) {
      await this.revokeNodeConsent(adminAccessToken, node.nodeId);
      await this.writeNode(adminAccessToken, { ...node, revocation: "complete" });
    }
  }

  async revokeNodeConsent(adminAccessToken: string, nodeId: string, consentPersonId?: string): Promise<void> {
    this.#runtime.revokeNode(nodeId);
    const current = await this.#nodeClient(adminAccessToken, nodeId);
    if (!current) throw new Error(`Keycloak has no client for node ${nodeId}.`);
    const personId = consentPersonId ?? nodeOf(current).personId,
      userId = await this.findUserId(adminAccessToken, personId);
    // A deleted account has no remaining consent to revoke. The device was disabled first.
    if (!userId) return;
    const consentPath = `/users/${encodeURIComponent(userId)}/consents`,
      consents = await this.#json<readonly { readonly clientId: string }[]>(adminAccessToken, consentPath);
    // Keycloak lists offline grants here even when the client never requested browser consent.
    // An absent grant needs no deletion; a failed DELETE is still an error, including HTTP 404.
    if (consents.some((consent) => consent.clientId === current.clientId))
      await this.#request(adminAccessToken, `${consentPath}/${encodeURIComponent(current.clientId)}`, {
        method: "DELETE",
      });
  }

  /** Authenticate the confidential login client without minting a service-account token. */
  async authenticateNode(nodeId: string, credential: string): Promise<boolean> {
    const response = await this.#fetch(this.#realmUrl("/protocol/openid-connect/token/introspect"), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "harness-client-authentication",
        client_id: `${nodeClientPrefix}${nodeId}`,
        client_secret: credential,
      }),
    });
    return response.ok;
  }

  /** A repository grant covers the objects inside that repository; an EntityRef grant covers only its object. */
  async authorize(input: {
    readonly userAccessToken: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }): Promise<KeycloakPermissionDecision> {
    const resource = encodeAuthorizationResource(input.resource);
    if (!this.#scopeKnown(input.action))
      return Object.freeze({ outcome: "denied", reasonCode: "unknown_scope", resource, scope: input.action });
    for (const candidate of coveringResources(input.resource, input.resourceAncestors)) {
      const response = await this.#fetch(this.#realmUrl("/protocol/openid-connect/token"), {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.userAccessToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:uma-ticket",
          audience: this.#config.resourceServerClientId,
          permission: `${candidate}#${input.action}`,
          response_mode: "decision",
        }),
      }).catch((cause: unknown) => {
        // A fetch rejection never produced an HTTP answer; keep the adapter's transport sentinel
        // so the authorization layer can distinguish it from a policy denial.
        throw (
          keycloakTlsFailure(cause) ??
          Object.assign(new Error("Keycloak authorization endpoint could not be reached.", { cause }), {
            code: "daemon_error",
          })
        );
      });
      // A 5xx carries no policy decision. Do not keep trying other candidates and report
      // `keycloak_denied`: the authorization layer must turn this into an availability failure.
      if (response.status >= 500 && response.status <= 599)
        throw Object.assign(new Error(`Keycloak authorization endpoint returned HTTP ${response.status}.`), {
          code: "keycloak_admin_rejected",
          status: response.status,
        });
      if (response.ok && ((await response.json()) as { readonly result?: unknown }).result === true)
        return Object.freeze({ outcome: "allowed", reasonCode: "keycloak_allowed", resource, scope: input.action });
    }
    return Object.freeze({ outcome: "denied", reasonCode: "keycloak_denied", resource, scope: input.action });
  }

  /**
   * Batch UMA evaluation with request-local covering-resource deduplication.
   * Never caches across calls, so revocations take effect immediately on the next request.
   */
  async authorizeBatch(input: {
    readonly userAccessToken: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }): Promise<readonly KeycloakPermissionDecision[]> {
    if (input.targets.length === 0) return [];
    const shortCircuit = Boolean(input.shortCircuit);
    if (!this.#scopeKnown(input.action)) {
      const first = encodeAuthorizationResource(input.targets[0]!.resource),
        denied = Object.freeze({
          outcome: "denied" as const,
          reasonCode: "unknown_scope" as const,
          resource: first,
          scope: input.action,
        });
      return shortCircuit
        ? [denied]
        : input.targets.map((target) =>
            Object.freeze({
              outcome: "denied" as const,
              reasonCode: "unknown_scope" as const,
              resource: encodeAuthorizationResource(target.resource),
              scope: input.action,
            }),
          );
    }
    const candidateGranted = new Map<string, boolean>(),
      decisions: KeycloakPermissionDecision[] = [];
    const checkResource = async (candidate: AuthorizationResource): Promise<boolean> => {
      const encoded = encodeAuthorizationResource(candidate),
        cached = candidateGranted.get(encoded);
      if (cached !== undefined) return cached;
      const result = await this.authorize({
        userAccessToken: input.userAccessToken,
        action: input.action,
        resource: candidate,
      });
      const granted = result.outcome === "allowed";
      candidateGranted.set(encoded, granted);
      return granted;
    };
    for (const target of input.targets) {
      const encoded = encodeAuthorizationResource(target.resource);
      let granted = false;
      if (target.resource.kind === "entity") {
        const covering: AuthorizationResource[] = [
          { kind: "repository", repoId: target.resource.repoId },
          ...(target.resourceAncestors ?? []),
          target.resource,
        ];
        const seen = new Set<string>();
        for (const candidate of covering) {
          const key = encodeAuthorizationResource(candidate);
          if (seen.has(key)) continue;
          seen.add(key);
          if (await checkResource(candidate)) {
            granted = true;
            break;
          }
        }
      } else {
        granted = await checkResource(target.resource);
      }
      const decision: KeycloakPermissionDecision = Object.freeze({
        outcome: granted ? "allowed" : "denied",
        reasonCode: granted ? "keycloak_allowed" : "keycloak_denied",
        resource: encoded,
        scope: input.action,
      });
      decisions.push(decision);
      if (!granted && shortCircuit) break;
    }
    return decisions;
  }

  /** Evaluate the authenticated person against the center realm's current grants. */
  async authorizePerson(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }): Promise<KeycloakPermissionDecision> {
    const first = await this.#attemptAuthorizePerson(input);
    if ("value" in first) return first.value;
    if (!staleIdentifierResponse(first.error)) throw first.error;
    this.#directory.clientUuid = undefined;
    this.#directory.userIds.delete(input.personId);
    this.#directory.resourceIds.clear();
    return this.#authorizePersonOnce(input);
  }

  /**
   * Batch policy evaluation for one person with request-local covering-resource deduplication.
   * Evaluates each unique covering resource at most once per batch without cross-request caching.
   */
  async authorizePersonBatch(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }): Promise<readonly KeycloakPermissionDecision[]> {
    if (input.targets.length === 0) return [];
    const first = await this.#attemptAuthorizePersonBatch(input);
    if ("value" in first) return first.value;
    if (!staleIdentifierResponse(first.error)) throw first.error;
    this.#directory.clientUuid = undefined;
    this.#directory.userIds.clear();
    this.#directory.resourceIds.clear();
    return this.#authorizePersonBatchOnce(input);
  }

  async #attemptAuthorizePersonBatch(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }): Promise<{ readonly value: readonly KeycloakPermissionDecision[] } | { readonly error: unknown }> {
    try {
      return { value: await this.#authorizePersonBatchOnce(input) };
    } catch (error) {
      return { error };
    }
  }

  async #attemptAuthorizePerson(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }): Promise<{ readonly value: KeycloakPermissionDecision } | { readonly error: unknown }> {
    try {
      return { value: await this.#authorizePersonOnce(input) };
    } catch (error) {
      return { error };
    }
  }

  #expectedTokenIssuer(): string | readonly string[] {
    const loopbackIssuer = this.#realmUrl("");
    return this.#config.issuer && this.#config.issuer !== loopbackIssuer
      ? [loopbackIssuer, this.#config.issuer]
      : loopbackIssuer;
  }

  /** Confirms the acting session token independently of the center's Admin REST principal. */
  async validateUserAccessToken(token: string, personId: string): Promise<boolean> {
    const now = Date.now(),
      expiresAt = jwtExpiry(token),
      digest = tokenDigest(token),
      cached = this.#runtime.userTokenValidity.get(digest, now);
    if (expiresAt > 0 && expiresAt <= now) return false;
    if (cached && cached.expiresAt > now) {
      if (this.#runtime.revocations.isPersonRevokedAt(cached.personId, undefined, now)) {
        this.#runtime.userTokenValidity.delete(digest);
        return false;
      }
      return cached.personId === personId;
    }
    if (isCompactJws(token)) {
      try {
        const claims = await this.#runtime.jwks.verifyJwt({
          token,
          url: this.#config.url,
          issuer: this.#expectedTokenIssuer(),
          realm: this.#config.realm,
          audience: this.#config.resourceServerClientId,
          fetch: this.#fetch,
          now,
        });
        const claimPerson =
          typeof claims.harness_person_id === "string"
            ? claims.harness_person_id
            : typeof claims.sub === "string"
              ? claims.sub
              : undefined;
        const expMs = typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1_000 : 0;
        const iatMs = typeof claims.iat === "number" ? claims.iat * 1_000 : undefined;
        if (
          claimPerson !== personId ||
          expMs <= now ||
          this.#runtime.revocations.isPersonRevokedAt(personId, iatMs, now) ||
          (typeof claims.sub === "string" && this.#runtime.revocations.isSubjectRevokedAt(claims.sub, iatMs, now))
        )
          return false;
        this.#runtime.userTokenValidity.set(digest, { personId, expiresAt: expMs }, { expiresAt: expMs, now });
        return true;
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (code === "daemon_error" || code === "keycloak_tls_certificate_error") throw error;
        if (code === "keycloak_jwks_unavailable" || code === "keycloak_jwks_invalid") {
          throw Object.assign(new Error(error instanceof Error ? error.message : "Keycloak JWKS unavailable."), {
            code: "keycloak_admin_rejected",
            cause: error,
          });
        }
        return false;
      }
    }
    const response = await this.#fetch(this.#realmUrl("/protocol/openid-connect/userinfo"), {
      headers: { authorization: `Bearer ${token}` },
    }).catch((cause: unknown) => {
      throw (
        keycloakTlsFailure(cause) ??
        Object.assign(new Error("Keycloak userinfo could not be reached.", { cause }), { code: "daemon_error" })
      );
    });
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok)
      throw Object.assign(new Error(`Keycloak userinfo returned HTTP ${response.status}.`), {
        code: "keycloak_admin_rejected",
        status: response.status,
      });
    const identity = (await response.json()) as { readonly sub?: unknown; readonly harness_person_id?: unknown },
      valid =
        identity.harness_person_id === personId ||
        (identity.harness_person_id === undefined && identity.sub === personId);
    if (valid && expiresAt > now)
      this.#runtime.userTokenValidity.set(digest, { personId, expiresAt }, { expiresAt, now });
    return valid;
  }

  async #authorizePersonOnce(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }): Promise<KeycloakPermissionDecision> {
    const resource = encodeAuthorizationResource(input.resource),
      denied = (reasonCode: KeycloakPermissionDecision["reasonCode"]) =>
        Object.freeze({ outcome: "denied" as const, reasonCode, resource, scope: input.action });
    if (!this.#scopeKnown(input.action)) return denied("unknown_scope");
    const userId = await this.#cachedUserId(input.adminAccessToken, input.personId);
    if (!userId) return denied("keycloak_denied");
    const server = `/clients/${await this.#clientUuid(input.adminAccessToken)}/authz/resource-server`;
    for (const candidate of coveringResources(input.resource, input.resourceAncestors)) {
      const resourceId = await this.#cachedResourceId(input.adminAccessToken, server, candidate);
      // A resource nobody was ever granted on has no permission to evaluate.
      if (!resourceId) continue;
      const evaluation = (await (
        await this.#request(input.adminAccessToken, `${server}/policy/evaluate`, {
          method: "POST",
          body: JSON.stringify({
            userId,
            roleIds: [],
            entitlements: false,
            context: { attributes: {} },
            resources: [{ _id: resourceId, scopes: [{ name: input.action }] }],
          }),
        })
      ).json()) as { readonly status?: unknown; readonly results?: readonly { readonly status?: unknown }[] };
      if (
        evaluation.status === "PERMIT" &&
        Array.isArray(evaluation.results) &&
        evaluation.results.length > 0 &&
        evaluation.results.every((result) => result.status === "PERMIT")
      )
        return Object.freeze({ outcome: "allowed", reasonCode: "keycloak_allowed", resource, scope: input.action });
    }
    return denied("keycloak_denied");
  }

  async #authorizePersonBatchOnce(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }): Promise<readonly KeycloakPermissionDecision[]> {
    const shortCircuit = Boolean(input.shortCircuit);
    const deniedFor = (resource: string, reasonCode: KeycloakPermissionDecision["reasonCode"]) =>
      Object.freeze({ outcome: "denied" as const, reasonCode, resource, scope: input.action });
    if (!this.#scopeKnown(input.action)) {
      return shortCircuit
        ? [deniedFor(encodeAuthorizationResource(input.targets[0]!.resource), "unknown_scope")]
        : input.targets.map((target) => deniedFor(encodeAuthorizationResource(target.resource), "unknown_scope"));
    }
    const userId = await this.#cachedUserId(input.adminAccessToken, input.personId);
    if (!userId) {
      return shortCircuit
        ? [deniedFor(encodeAuthorizationResource(input.targets[0]!.resource), "keycloak_denied")]
        : input.targets.map((target) => deniedFor(encodeAuthorizationResource(target.resource), "keycloak_denied"));
    }
    const server = `/clients/${await this.#clientUuid(input.adminAccessToken)}/authz/resource-server`,
      candidateGranted = new Map<string, boolean>(),
      decisions: KeycloakPermissionDecision[] = [];
    for (const target of input.targets) {
      const resource = encodeAuthorizationResource(target.resource);
      let granted = false;
      for (const candidate of coveringResources(target.resource, target.resourceAncestors)) {
        let permitted = candidateGranted.get(candidate);
        if (permitted === undefined) {
          const resourceId = await this.#cachedResourceId(input.adminAccessToken, server, candidate);
          if (!resourceId) {
            permitted = false;
          } else {
            const evaluation = (await (
              await this.#request(input.adminAccessToken, `${server}/policy/evaluate`, {
                method: "POST",
                body: JSON.stringify({
                  userId,
                  roleIds: [],
                  entitlements: false,
                  context: { attributes: {} },
                  resources: [{ _id: resourceId, scopes: [{ name: input.action }] }],
                }),
              })
            ).json()) as { readonly status?: unknown; readonly results?: readonly { readonly status?: unknown }[] };
            permitted =
              evaluation.status === "PERMIT" &&
              Array.isArray(evaluation.results) &&
              evaluation.results.length > 0 &&
              evaluation.results.every((result) => result.status === "PERMIT");
          }
          candidateGranted.set(candidate, permitted);
        }
        if (permitted) {
          granted = true;
          break;
        }
      }
      const decision = granted
        ? Object.freeze({
            outcome: "allowed" as const,
            reasonCode: "keycloak_allowed" as const,
            resource,
            scope: input.action,
          })
        : deniedFor(resource, "keycloak_denied");
      decisions.push(decision);
      if (!granted && shortCircuit) break;
    }
    return decisions;
  }

  async #ensureConsentClientScope(token: string): Promise<string> {
    const scopes = await this.#json<readonly ClientScopeRepresentation[]>(token, "/client-scopes"),
      existing = scopes.find((scope) => scope.name === consentClientScopeName);
    if (existing && typeof existing.id === "string" && existing.id) {
      const aligned =
        existing.protocol === consentClientScopeProtocol &&
        existing.attributes?.["include.in.token.scope"] === "true" &&
        existing.attributes?.["display.on.consent.screen"] === "false";
      if (!aligned)
        await this.#request(token, `/client-scopes/${encodeURIComponent(existing.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            ...existing,
            name: consentClientScopeName,
            protocol: consentClientScopeProtocol,
            attributes: {
              ...existing.attributes,
              ...consentClientScopeAttributes,
            },
          }),
        });
      return existing.id;
    }
    const response = await this.#request(token, "/client-scopes", {
      method: "POST",
      body: JSON.stringify({
        name: consentClientScopeName,
        protocol: consentClientScopeProtocol,
        attributes: { ...consentClientScopeAttributes },
      }),
    });
    const fromHeader = locationId(response);
    if (fromHeader) return fromHeader;
    const text = await response.text();
    if (text) {
      const parsed = JSON.parse(text) as { readonly id?: unknown };
      if (typeof parsed.id === "string" && parsed.id) return parsed.id;
    }
    const refreshed = await this.#json<readonly ClientScopeRepresentation[]>(token, "/client-scopes"),
      created = refreshed.find((scope) => scope.name === consentClientScopeName);
    if (typeof created?.id === "string" && created.id) return created.id;
    throw new Error(`Keycloak did not return an id for client scope ${consentClientScopeName}.`);
  }

  async #syncManagedClientConsentScope(
    token: string,
    clientUuid: string,
    enabled: boolean,
    consentScopeId?: string,
  ): Promise<void> {
    const clientPath = `/clients/${encodeURIComponent(clientUuid)}`,
      defaultPath = `${clientPath}/default-client-scopes`,
      optionalPath = `${clientPath}/optional-client-scopes`;
    if (enabled) {
      const scopeId = consentScopeId ?? (await this.#ensureConsentClientScope(token));
      // Keycloak 26.7.3 skips PUT default-client-scopes when the client already maps the same scope
      // as optional (JpaRealmProvider.addClientScopes); remove the optional mapping first to promote it.
      const optionalScopes = await this.#json<readonly ClientScopeRepresentation[]>(token, optionalPath),
        optionalConsent = optionalScopes.find((scope) => scope.name === consentClientScopeName || scope.id === scopeId);
      const optionalConsentId =
        typeof optionalConsent?.id === "string" && optionalConsent.id ? optionalConsent.id : undefined;
      if (optionalConsentId)
        await this.#request(
          token,
          `${optionalPath}/${encodeURIComponent(optionalConsentId)}`,
          { method: "DELETE" },
          true,
        );
      try {
        await this.#request(token, `${defaultPath}/${encodeURIComponent(scopeId)}`, { method: "PUT" });
      } catch (error) {
        if (optionalConsentId) {
          try {
            await this.#request(token, `${optionalPath}/${encodeURIComponent(optionalConsentId)}`, { method: "PUT" });
          } catch (rollbackError) {
            throw new KeycloakConsentScopeRollbackError(error, rollbackError);
          }
        }
        throw error;
      }
      return;
    }
    const attached = await this.#json<readonly ClientScopeRepresentation[]>(token, defaultPath),
      consent = attached.find((scope) => scope.name === consentClientScopeName);
    if (consent && typeof consent.id === "string" && consent.id)
      await this.#request(token, `${defaultPath}/${encodeURIComponent(consent.id)}`, { method: "DELETE" }, true);
  }

  async #nodeClient(token: string, nodeId: string): Promise<NodeClient | undefined> {
    const clientId = `${nodeClientPrefix}${nodeId}`,
      clients = await this.#json<readonly NodeClient[]>(token, `/clients?clientId=${encodeURIComponent(clientId)}`);
    return clients.find((client) => client.clientId === clientId);
  }

  async #clientUuid(token: string): Promise<string> {
    if (this.#directory.clientUuid) return this.#directory.clientUuid;
    const clients = await this.#json<readonly { readonly id?: unknown }[]>(
      token,
      `/clients?clientId=${encodeURIComponent(this.#config.resourceServerClientId)}`,
    );
    const id = clients[0]?.id;
    if (typeof id !== "string" || !id) throw new Error(`Keycloak resource-server client is missing.`);
    this.#directory.clientUuid = id;
    return id;
  }

  async #cachedUserId(token: string, personId: string): Promise<string | undefined> {
    const cached = this.#directory.userIds.get(personId);
    if (cached) return cached;
    const userId = await this.findUserId(token, personId);
    if (userId) this.#directory.userIds.set(personId, userId);
    return userId;
  }

  async #cachedResourceId(token: string, server: string, resource: string): Promise<string | undefined> {
    const cached = this.#directory.resourceIds.get(resource);
    if (cached) return cached;
    const found = await this.#json<readonly { readonly _id: string; readonly name: string }[]>(
      token,
      `${server}/resource?name=${encodeURIComponent(resource)}&exactName=true`,
    );
    const resourceId = found.find((item) => item.name === resource)?._id;
    if (resourceId) this.#directory.resourceIds.set(resource, resourceId);
    return resourceId;
  }

  async #named(token: string, server: string, name: string): Promise<{ readonly id: string } | undefined> {
    const response = await this.#request(token, `${server}/policy/search?name=${encodeURIComponent(name)}`),
      text = await response.text();
    return text === "" ? undefined : { id: requiredId(JSON.parse(text), name) };
  }

  async #pages<T>(token: string, path: string, query = ""): Promise<T[]> {
    const items: T[] = [];
    for (let first = 0; ; first += 100) {
      const page = await this.#json<T[]>(token, `${path}?first=${first}&max=100${query ? `&${query}` : ""}`);
      items.push(...page);
      if (page.length < 100) return items;
    }
  }

  async #collection(token: string, path: string): Promise<Map<string, KeycloakRole>> {
    const entries = new Map<string, KeycloakRole>();
    for (const item of await this.#pages<NamedRepresentation>(token, path))
      if (typeof item.name === "string" && typeof item.id === "string")
        entries.set(item.name, { ...item, name: item.name, id: item.id });
    return entries;
  }

  async #ensure(
    token: string,
    collection: string,
    entries: Map<string, KeycloakRole>,
    name: string,
    body: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (entries.has(name)) return;
    const response = await this.#request(token, collection, { method: "POST", body: JSON.stringify(body) });
    // Client-role POST returns a Location containing the name, not the role id.
    const item = collection.endsWith("/roles")
      ? await this.#json<NamedRepresentation>(token, `${collection}/${encodeURIComponent(name)}`)
      : ((await response.json()) as NamedRepresentation);
    if (typeof item.id !== "string" || !item.id) throw new Error(`Keycloak did not return an id for ${name}.`);
    entries.set(name, { ...item, id: item.id, name });
  }

  async #json<T>(token: string, path: string): Promise<T> {
    const response = await this.#request(token, path);
    return (await response.json()) as T;
  }

  async #request(
    token: string,
    path: string,
    init: RequestInit = {},
    allowNotFound: boolean = identityAdminNotFoundPolicy.defaultValue.allowNotFoundByDefault,
  ): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase(),
      retryable = method === "GET" || (method === "POST" && path.endsWith("/authz/resource-server/policy/evaluate")),
      retryBackoffMs = retryable ? KEYCLOAK_WARMING_RETRY_BACKOFF_MS : [];
    const send = (accessToken: string) =>
      this.#fetch(this.#adminUrl(path), {
        ...init,
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...init.headers },
      }).catch((cause: unknown) => {
        throw (
          keycloakTlsFailure(cause) ??
          Object.assign(new Error(`Keycloak Admin REST ${path} could not be reached.`, { cause }), {
            code: "daemon_error",
          })
        );
      });
    const sendWithRetry = async (accessToken: string): Promise<Response> => {
      for (let attempt = 0; attempt <= retryBackoffMs.length; attempt += 1) {
        const outcome = await send(accessToken).then(
          (response) => ({ ok: true as const, response }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        if (outcome.ok) {
          if (attempt < retryBackoffMs.length && (outcome.response.status === 502 || outcome.response.status === 504)) {
            if (outcome.response.body)
              await outcome.response.body.cancel().then(
                () => undefined,
                () => undefined,
              );
            await waitRetryDelay(retryBackoffMs[attempt]!);
            continue;
          }
          return outcome.response;
        }
        const { error } = outcome,
          candidate =
            typeof error === "object" && error !== null
              ? (error as { readonly code?: unknown; readonly cause?: unknown })
              : null,
          cause =
            typeof candidate?.cause === "object" && candidate.cause !== null
              ? (candidate.cause as { readonly name?: unknown; readonly code?: unknown })
              : null,
          aborted = init.signal?.aborted === true || cause?.name === "AbortError" || cause?.code === "ABORT_ERR";
        if (attempt >= retryBackoffMs.length || candidate?.code !== "daemon_error" || aborted) throw error;
        await waitRetryDelay(retryBackoffMs[attempt]!);
      }
      return await send(accessToken);
    };
    let response = await sendWithRetry(this.#refreshedAdminAccessToken ?? token);
    // dec_B0B79908FE04BBA7766035765B/CH3: at most one refresh per evaluation, even across lookups.
    if (response.status === 401 && this.#refreshAdminAccessToken && this.#refreshedAdminAccessToken === undefined) {
      this.#refreshedAdminAccessToken = await this.#refreshAdminAccessToken(token);
      response = await sendWithRetry(this.#refreshedAdminAccessToken);
    }
    if (
      !response.ok &&
      !(allowNotFound && response.status === identityAdminNotFoundPolicy.defaultValue.toleratedStatus)
    )
      throw Object.assign(new Error(`Keycloak Admin REST ${path} returned HTTP ${response.status}.`), {
        code: "keycloak_admin_rejected",
        status: response.status,
        path,
      });
    return response;
  }

  #adminUrl(path: string): string {
    return `${this.#config.url.replace(/\/$/u, "")}/admin/realms/${encodeURIComponent(this.#config.realm)}${path}`;
  }

  #realmUrl(path: string): string {
    return `${this.#config.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(this.#config.realm)}${path}`;
  }
}

const KEYCLOAK_WARMING_RETRY_BACKOFF_MS = [150, 350] as const;

function waitRetryDelay(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref?.();
  });
}

function staleIdentifierResponse(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { readonly status?: unknown; readonly path?: unknown };
  return (
    candidate.status === 404 ||
    (candidate.status === 400 && typeof candidate.path === "string" && candidate.path.endsWith("/policy/evaluate"))
  );
}

function jwtExpiry(token: string): number {
  const encoded = token.split(".")[1];
  if (!encoded) return 0;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { readonly exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1_000 : 0;
  } catch {
    return 0;
  }
}

function coveringResources(
  resource: AuthorizationResource,
  ancestors: readonly AuthorizationResource[] = [],
): readonly string[] {
  const encoded = encodeAuthorizationResource(resource);
  return resource.kind === "entity"
    ? [
        ...new Set([
          encodeAuthorizationResource({ kind: "repository", repoId: resource.repoId }),
          ...ancestors.map(encodeAuthorizationResource),
          encoded,
        ]),
      ]
    : [encoded];
}

function isActiveNode(node: KeycloakNode): boolean {
  return node.state === "active" && node.revocation === "complete";
}

function locationId(response: Response): string | undefined {
  const location = response.headers.get("location");
  if (!location) return undefined;
  const segment = location.split("/").filter(Boolean).at(-1);
  return segment ? decodeURIComponent(segment) : undefined;
}

/** The client representation one node is created or moved with; its secret travels only with creation. */
function nodeClientBody(config: KeycloakPolicyAdapterConfig, node: KeycloakNode): Readonly<Record<string, unknown>> {
  return {
    clientId: `${nodeClientPrefix}${node.nodeId}`,
    enabled: isActiveNode(node),
    publicClient: false,
    serviceAccountsEnabled: true,
    fullScopeAllowed: managedClientScopePolicy.defaultValue.fullScopeAllowed,
    standardFlowEnabled: true,
    directAccessGrantsEnabled: false,
    redirectUris: ["http://127.0.0.1/*"],
    attributes: {
      [personAttribute]: node.personId,
      harness_device: JSON.stringify(node),
      "access.token.lifespan": nodeAccessTokenLifespan,
      ...keycloakLoginAttributes,
    },
    protocolMappers: keycloakLoginMappers(config.resourceServerClientId),
  };
}

function nodeOf(client: NodeClient): KeycloakNode {
  return Object.freeze(JSON.parse(client.attributes!.harness_device!) as KeycloakNode);
}

function newDevice(node: NodeRegistration): KeycloakNode {
  return {
    nodeId: node.nodeId,
    personId: node.personId,
    systemName: node.systemName ?? node.nodeId,
    displayName: node.displayName ?? node.nodeId,
    platform: node.platform ?? "unknown",
    registeredAt: node.registeredAt ?? new Date().toISOString(),
    state: "active",
    revision: 1,
    revocation: "complete",
  };
}

function requiredId(value: unknown, name: string, field = "id"): string {
  const id = (value as Readonly<Record<string, unknown>> | null)?.[field];
  if (typeof id !== "string" || !id) throw new Error(`Keycloak did not return an id for ${name}.`);
  return id;
}
