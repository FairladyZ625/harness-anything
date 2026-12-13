import { validatePolicyGroupScopes } from "@harness-anything/kernel/internal/domain/policy-groups.ts";
import {
  policyActionDeclarations,
  baseEntityPolicyActions,
  executionCredentialRejected,
  type RuntimeExecutionPrincipal,
  assertAcyclicPolicyGroups,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  encodeAuthorizationResource,
  registeredArtifactActionPolicyActions,
  type AuthorizationGrant,
  type AuthorizationIdentityDirectoryPort,
  type AuthorizationNode,
  type AuthorizationNodeCredentialPort,
  type AuthorizationPermissionDecision,
  type AuthorizationPolicyAdministrationPort,
  type AuthorizationPolicyGroup,
  type AuthorizationResource,
  type AuthorizationDecisionPort,
  type PolicyGroup,
} from "@harness-anything/kernel";
import { randomBytes, randomUUID } from "node:crypto";
import {
  BuiltinStateCache,
  builtinSessionLifetimeBounds,
  findSession,
  hashSecret,
  hashToken,
  type BuiltinState,
  type BuiltinUser,
  verifySecret,
} from "./state.ts";
import { identityPluginRequired } from "./collaboration.ts";

export interface BuiltinPolicyAdapterConfig {
  readonly userRoot: string;
  readonly mode?: "builtin";
  /** Canonical accepted Artifact scopes, read from durable declarations in another process. */
  readonly readArtifactActionScopes?: () => Promise<readonly string[]>;
}
export type BuiltinPolicyGroup = AuthorizationPolicyGroup;
export type BuiltinNode = AuthorizationNode;
export type BuiltinPermissionDecision = AuthorizationPermissionDecision;

export class BuiltinPolicyAdapter
  implements
    AuthorizationPolicyAdministrationPort,
    AuthorizationIdentityDirectoryPort,
    AuthorizationNodeCredentialPort,
    AuthorizationDecisionPort
{
  readonly credentialCapabilities = Object.freeze({ changeOwn: true, resetOthers: false });
  readonly policyRef = "builtin-policy@1";
  readonly authority = "builtin";
  readonly deniedReasonCode = "builtin_denied";
  readonly sessionLifetimeBounds = builtinSessionLifetimeBounds;
  readonly #root: string;
  readonly #knownScopes = new Set([
    ...policyActionDeclarations().map((item) => item.policyAction),
    ...baseEntityPolicyActions,
  ]);
  readonly #readArtifactActionScopes: () => Promise<readonly string[]>;
  readonly #stateCache = new BuiltinStateCache();
  #centerToken: string | undefined;
  constructor(config: BuiltinPolicyAdapterConfig) {
    this.#root = config.userRoot;
    this.#readArtifactActionScopes =
      config.readArtifactActionScopes ?? (async () => registeredArtifactActionPolicyActions());
  }
  withFetchPort(): BuiltinPolicyAdapter {
    return new BuiltinPolicyAdapter({ userRoot: this.#root, readArtifactActionScopes: this.#readArtifactActionScopes });
  }
  async issueExecutionCredential(token: string, principal: RuntimeExecutionPrincipal): Promise<string> {
    this.#assertCenter(token);
    if (principal.source !== "local") throw identityPluginRequired();
    if (this.owner()?.personId !== principal.personId) throw executionCredentialRejected();
    const credential = `harness-execution-${principal.dispatchId}:${randomBytes(32).toString("base64url")}`;
    this.#writeUnchecked((state) => ({
      ...state,
      sessions: [
        ...state.sessions.filter((session) => session.executionPrincipal?.dispatchId !== principal.dispatchId),
        {
          tokenHash: hashToken(credential),
          personId: principal.personId,
          subject: `execution:${principal.dispatchId}`,
          expiresAt: Date.parse(principal.expiresAt),
          sessionExpiresAt: null,
          roles: [],
          executionPrincipal: principal,
        },
      ],
    }));
    return credential;
  }
  async authenticateExecutionCredential(token: string, credential: string): Promise<RuntimeExecutionPrincipal> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    const session = state.sessions.find((entry) => entry.tokenHash === hashToken(credential));
    if (!session?.executionPrincipal) throw executionCredentialRejected("authentication");
    return this.#resolveExecutionPrincipal(state, session.executionPrincipal.dispatchId);
  }
  async readExecutionPrincipal(
    token: string,
    dispatchId: string,
    options?: { readonly hostSettlement?: boolean },
  ): Promise<RuntimeExecutionPrincipal> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    return this.#resolveExecutionPrincipal(state, dispatchId, options);
  }
  async revokeExecutionCredential(token: string, dispatchId: string): Promise<void> {
    await this.#write(token, (state) => ({
      ...state,
      sessions: state.sessions.filter((session) => session.executionPrincipal?.dispatchId !== dispatchId),
    }));
  }
  #resolveExecutionPrincipal(
    state: BuiltinState,
    dispatchId: string,
    options?: { readonly hostSettlement?: boolean },
  ): RuntimeExecutionPrincipal {
    const session = state.sessions.find((entry) => entry.executionPrincipal?.dispatchId === dispatchId);
    if (!session?.executionPrincipal) throw executionCredentialRejected("revoked", { dispatchId });
    if (!options?.hostSettlement && session.expiresAt <= Date.now())
      throw executionCredentialRejected("expired", {
        expiresAt: session.executionPrincipal.expiresAt,
        dispatchId: session.executionPrincipal.dispatchId,
        role: session.executionPrincipal.role,
      });
    return session.executionPrincipal;
  }
  readSessionLifetime(token: string): Promise<number> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    return Promise.resolve(state.sessionLifetimeSeconds);
  }
  writeSessionLifetime(token: string, seconds: number): Promise<void> {
    return this.#write(token, (state) => ({ ...state, sessionLifetimeSeconds: boundedLifetime(seconds) }));
  }
  async syncBasePolicy(token: string): Promise<{ readonly scopeCount: number; readonly groupCount: number }> {
    this.#assertCenter(token);
    const artifactScopes = await this.#readArtifactActionScopes(),
      base = deriveBasePolicyGroups(undefined, artifactScopes);
    assertAcyclicPolicyGroups(base);
    await this.materializeGrants(token);
    return Object.freeze({ scopeCount: this.#knownScopes.size + artifactScopes.length, groupCount: base.length });
  }
  validatePolicyGroups(groups: readonly PolicyGroup[]): void {
    const scope = validatePolicyGroupScopes(
      groups,
      (scope) =>
        this.#knownScopes.has(scope) ||
        /^entity-kind\/KND-[0-9a-f]{32}\/(?:import|update|archive|delete)$/u.test(scope),
    );
    if (scope !== null) throw new Error(`Unknown built-in action scope ${scope}.`);
  }
  syncLoginClients(token: string): Promise<void> {
    this.#assertCenter(token);
    return Promise.resolve();
  }
  async readPolicyGroups(token: string): Promise<readonly BuiltinPolicyGroup[]> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    const scopes = await this.#readArtifactActionScopes();
    return [
      ...deriveBasePolicyGroups(undefined, scopes).map((group) => ({ ...group, displayName: group.id })),
      ...(state.policyGroups ?? []),
    ];
  }
  async writePolicyGroup(
    token: string,
    group: BuiltinPolicyGroup,
    current: BuiltinPolicyGroup | undefined,
  ): Promise<void> {
    this.#assertCenter(token);
    void current;
    await this.#write(token, (state) => ({
      ...state,
      policyGroups: [...(state.policyGroups ?? []).filter((item) => item.id !== group.id), group],
    }));
  }
  async deletePolicyGroup(token: string, groupId: string): Promise<void> {
    this.#assertCenter(token);
    await this.#write(token, (state) => ({
      ...state,
      policyGroups: (state.policyGroups ?? []).filter((item) => item.id !== groupId),
    }));
  }
  async readGrants(token: string): Promise<readonly AuthorizationGrant[]> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    return this.#grants(state).map(({ scopes: _scopes, ...grant }) => grant);
  }
  async writeGrant(token: string, grant: AuthorizationGrant, scopes: readonly string[]): Promise<void> {
    this.#assertCenter(token);
    const owner = this.owner();
    if (grant.userIds.some((userId) => userId !== owner?.userId)) throw identityPluginRequired();
    await this.#write(token, (state) => ({
      ...state,
      grants: [
        ...this.#grants(state).filter((item) => item.groupId !== grant.groupId || item.resource !== grant.resource),
        ...(grant.userIds.length ? [{ ...grant, scopes }] : []),
      ],
    }));
  }
  async claimRepositoryOwner(token: string, repoId: string, personId: string): Promise<void> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    const user = state.owner?.personId === personId ? state.owner : undefined;
    if (!user)
      throw Object.assign(new Error(`No built-in account carries Harness person ${personId}.`), {
        code: "access_person_unknown",
      });
    const owner = state.repositoryOwners[repoId];
    if (owner && owner !== personId)
      throw Object.assign(new Error(`Repository ${repoId} is already claimed by the center.`), {
        code: "repository_already_claimed",
      });
    await this.#write(token, (next) => ({
      ...next,
      repositoryOwners: { ...next.repositoryOwners, [repoId]: personId },
    }));
    if (!owner)
      await this.writeGrant(
        token,
        { groupId: "admin", resource: repoId, userIds: [user.userId] },
        effectivePolicyGroupScopes(await this.readPolicyGroups(token), "admin"),
      );
  }
  async materializeGrants(token: string, groupIds?: ReadonlySet<string>): Promise<void> {
    this.#assertCenter(token);
    const groups = await this.readPolicyGroups(token);
    for (const grant of await this.readGrants(token))
      if (groupIds?.has(grant.groupId) ?? true)
        await this.writeGrant(
          token,
          grant,
          groups.some((group) => group.id === grant.groupId) ? effectivePolicyGroupScopes(groups, grant.groupId) : [],
        );
  }
  async readPeople(
    token: string,
  ): Promise<readonly { readonly userId: string; readonly personId: string; readonly username: string }[]> {
    this.#assertCenter(token);
    const owner = this.owner();
    return owner ? [{ userId: owner.userId, personId: owner.personId, username: owner.username }] : [];
  }
  async findUserId(token: string, personId: string): Promise<string | undefined> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    const owner = state.owner;
    return owner?.personId === personId ? owner.userId : undefined;
  }
  async writePasswordCredential(token: string, personId: string, password: string): Promise<void> {
    const state = this.#readState();
    this.#assertCenterInState(state, token);
    if (password.length === 0)
      throw Object.assign(new Error("A password cannot be empty."), { code: "password_invalid" });
    const owner = state.owner;
    if (!owner || owner.personId !== personId)
      throw Object.assign(new Error(`No built-in account carries Harness person ${personId}.`), {
        code: "access_person_unknown",
      });
    const next = hashSecret(password);
    await this.#write(token, (current) => ({
      ...current,
      owner: { ...owner, passwordSalt: next.salt, passwordHash: next.hash },
    }));
  }
  async readPersonTeams(token: string, personId: string): Promise<readonly string[]> {
    this.#assertCenter(token);
    if (this.owner()?.personId !== personId)
      throw Object.assign(new Error(`No built-in account carries Harness person ${personId}.`), {
        code: "access_person_unknown",
      });
    return [];
  }
  async readTeam(token: string, teamId: string): Promise<{ readonly id: string; readonly name: string }> {
    this.#assertCenter(token);
    void teamId;
    throw identityPluginRequired();
  }
  async readTeams(token: string): Promise<readonly { readonly id: string; readonly name: string }[]> {
    this.#assertCenter(token);
    return [];
  }
  async readTeamMembers(token: string, teamId: string): Promise<readonly string[]> {
    this.#assertCenter(token);
    void teamId;
    throw identityPluginRequired();
  }
  async createTeam(token: string, name: string): Promise<void> {
    this.#assertCenter(token);
    void name;
    throw identityPluginRequired();
  }
  async updateTeam(token: string, teamId: string, name: string): Promise<void> {
    this.#assertCenter(token);
    void teamId;
    void name;
    throw identityPluginRequired();
  }
  async deleteTeam(token: string, teamId: string): Promise<void> {
    this.#assertCenter(token);
    void teamId;
    throw identityPluginRequired();
  }
  async setTeamMember(token: string, teamId: string, userId: string, held: boolean): Promise<void> {
    this.#assertCenter(token);
    void teamId;
    void userId;
    void held;
    throw identityPluginRequired();
  }
  async readNodes(token: string): Promise<readonly BuiltinNode[]> {
    this.#assertCenter(token);
    return [];
  }
  async readNode(token: string, nodeId: string): Promise<BuiltinNode | undefined> {
    this.#assertCenter(token);
    void nodeId;
    return undefined;
  }
  async createNode(
    token: string,
    registration: Pick<AuthorizationNode, "nodeId" | "personId"> &
      Partial<Pick<AuthorizationNode, "systemName" | "displayName" | "platform" | "registeredAt">>,
    secret: string,
  ): Promise<void> {
    this.#assertCenter(token);
    void registration;
    void secret;
    throw identityPluginRequired();
  }
  async writeNode(token: string, node: BuiltinNode): Promise<void> {
    this.#assertCenter(token);
    void node;
    throw identityPluginRequired();
  }
  async rotateNodeCredential(token: string, node: BuiltinNode, secret: string): Promise<void> {
    this.#assertCenter(token);
    void node;
    void secret;
    throw identityPluginRequired();
  }
  async deleteNode(token: string, nodeId: string): Promise<void> {
    this.#assertCenter(token);
    void nodeId;
    throw identityPluginRequired();
  }
  async revokeNode(token: string, node: BuiltinNode): Promise<void> {
    this.#assertCenter(token);
    void node;
    throw identityPluginRequired();
  }
  async transferNode(token: string, node: BuiltinNode, _previousPersonId: string): Promise<void> {
    this.#assertCenter(token);
    void node;
    throw identityPluginRequired();
  }
  async revokeNodes(token: string, nodes: readonly BuiltinNode[]): Promise<void> {
    this.#assertCenter(token);
    if (nodes.length) throw identityPluginRequired();
  }
  async revokeNodeConsent(token: string, nodeId: string, _consentPersonId?: string): Promise<void> {
    this.#assertCenter(token);
    void nodeId;
    throw identityPluginRequired();
  }
  async authenticateNode(nodeId: string, credential: string): Promise<boolean> {
    void nodeId;
    void credential;
    return false;
  }
  async authorize(input: {
    readonly userAccessToken: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }): Promise<BuiltinPermissionDecision> {
    const state = this.#readState(),
      session = findSession(state, input.userAccessToken);
    return this.#decision(state, session?.personId, input.action, input.resource, input.resourceAncestors);
  }
  async authorizeBatch(input: {
    readonly userAccessToken: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }): Promise<readonly BuiltinPermissionDecision[]> {
    const state = this.#readState(),
      session = findSession(state, input.userAccessToken);
    return this.#decisionBatch(state, session?.personId, input.action, input.targets, Boolean(input.shortCircuit));
  }
  async authorizePerson(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }): Promise<BuiltinPermissionDecision> {
    const state = this.#readState();
    this.#assertCenterInState(state, input.adminAccessToken);
    return this.#decision(state, input.personId, input.action, input.resource, input.resourceAncestors);
  }
  async authorizePersonBatch(input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }): Promise<readonly BuiltinPermissionDecision[]> {
    const state = this.#readState();
    this.#assertCenterInState(state, input.adminAccessToken);
    return this.#decisionBatch(state, input.personId, input.action, input.targets, Boolean(input.shortCircuit));
  }
  async validateUserAccessToken(token: string, personId: string): Promise<boolean> {
    return findSession(this.#readState(), token)?.personId === personId;
  }
  /** Session service uses this to mint the one center credential without exposing state internals. */
  issueCenterToken(): string {
    if (this.#centerToken && this.#isCenter(this.#centerToken)) return this.#centerToken;
    const token = `builtin-center.${randomUUID()}`;
    this.#centerToken = token;
    this.#writeUnchecked((state) => ({
      ...state,
      centerTokenHashes: [...new Set([...state.centerTokenHashes, hashToken(token)])],
    }));
    return token;
  }
  registerSession(token: string, record: Omit<import("./state.ts").BuiltinSessionRecord, "tokenHash">): void {
    this.#writeUnchecked((state) => ({
      ...state,
      sessions: [
        ...state.sessions.filter((item) => item.tokenHash !== hashToken(token)),
        { ...record, tokenHash: hashToken(token) },
      ],
    }));
  }
  removeSession(token: string): void {
    this.#writeUnchecked((state) => ({
      ...state,
      sessions: state.sessions.filter((item) => item.tokenHash !== hashToken(token)),
    }));
  }
  userByUsername(username: string): BuiltinUser | undefined {
    const owner = this.#readState().owner;
    return owner?.username === username ? owner : undefined;
  }
  verifyPassword(user: BuiltinUser, password: string): boolean {
    return verifySecret(password, user.passwordSalt, user.passwordHash);
  }
  addUser(
    input: Omit<BuiltinUser, "userId" | "passwordSalt" | "passwordHash"> & { readonly password: string },
  ): BuiltinUser {
    const state = this.#readState();
    if (state.owner)
      throw Object.assign(new Error("The built-in owner account has already been created."), {
        code: "bootstrap_admin_closed",
      });
    const hashed = hashSecret(input.password),
      user: BuiltinUser = {
        userId: randomUUID(),
        personId: input.personId,
        username: input.username,
        email: input.email,
        displayName: input.displayName,
        passwordSalt: hashed.salt,
        passwordHash: hashed.hash,
      };
    this.#stateCache.write(this.#root, { ...state, owner: user });
    return user;
  }
  owner(): BuiltinUser | undefined {
    return this.#readState().owner;
  }
  readCachedState(): BuiltinState {
    return this.#readState();
  }
  async #decision(
    state: BuiltinState,
    personId: string | undefined,
    action: string,
    resourceValue: AuthorizationResource,
    ancestors: readonly AuthorizationResource[] = [],
  ): Promise<BuiltinPermissionDecision> {
    const resource = encodeAuthorizationResource(resourceValue),
      denied = (reasonCode: string): BuiltinPermissionDecision =>
        Object.freeze({ outcome: "denied", reasonCode, resource, scope: action });
    const artifactScopes = await this.#readArtifactActionScopes();
    if (!this.#knownScopes.has(action) && !artifactScopes.includes(action)) return denied("unknown_scope");
    if (!personId) return denied(this.deniedReasonCode);
    const user = state.owner?.personId === personId ? state.owner : undefined;
    if (!user) return denied(this.deniedReasonCode);
    // These provider actions address a shared center or another machine. Ordinary
    // repository and policy administration still use the grants below.
    switch (action) {
      case "daemon-fleet-center-start":
      case "daemon-fleet-edge-sync":
      case "daemon-node-auto-claim":
      case "edge-auto-upgrade":
      case "daemon-connection-add":
      case "daemon-connection-update":
      case "daemon-connection-remove":
      case "daemon-connection-probe":
        throw identityPluginRequired();
    }
    const covered = coveringResources(resourceValue, ancestors);
    if (
      this.#grants(state, artifactScopes).some(
        (grant) =>
          grant.userIds.includes(user.userId) && covered.includes(grant.resource) && grant.scopes.includes(action),
      )
    )
      return Object.freeze({ outcome: "allowed", reasonCode: "builtin_allowed", resource, scope: action });
    return denied(this.deniedReasonCode);
  }
  async #decisionBatch(
    state: BuiltinState,
    personId: string | undefined,
    action: string,
    targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[],
    shortCircuit: boolean,
  ): Promise<readonly BuiltinPermissionDecision[]> {
    if (targets.length === 0) return [];
    const deniedFor = (resource: string, reasonCode: string): BuiltinPermissionDecision =>
      Object.freeze({ outcome: "denied", reasonCode, resource, scope: action });
    const artifactScopes = await this.#readArtifactActionScopes();
    if (!this.#knownScopes.has(action) && !artifactScopes.includes(action)) {
      return shortCircuit
        ? [deniedFor(encodeAuthorizationResource(targets[0]!.resource), "unknown_scope")]
        : targets.map((target) => deniedFor(encodeAuthorizationResource(target.resource), "unknown_scope"));
    }
    const user = personId && state.owner?.personId === personId ? state.owner : undefined;
    if (!user) {
      return shortCircuit
        ? [deniedFor(encodeAuthorizationResource(targets[0]!.resource), this.deniedReasonCode)]
        : targets.map((target) => deniedFor(encodeAuthorizationResource(target.resource), this.deniedReasonCode));
    }
    switch (action) {
      case "daemon-fleet-center-start":
      case "daemon-fleet-edge-sync":
      case "daemon-node-auto-claim":
      case "edge-auto-upgrade":
      case "daemon-connection-add":
      case "daemon-connection-update":
      case "daemon-connection-remove":
      case "daemon-connection-probe":
        throw identityPluginRequired();
    }
    const grantedResources = new Set(
      this.#grants(state, artifactScopes)
        .filter((grant) => grant.userIds.includes(user.userId) && grant.scopes.includes(action))
        .map((grant) => grant.resource),
    );
    const decisions: BuiltinPermissionDecision[] = [];
    for (const target of targets) {
      const resource = encodeAuthorizationResource(target.resource),
        covered = coveringResources(target.resource, target.resourceAncestors ?? []),
        granted = covered.some((candidate) => grantedResources.has(candidate));
      const decision: BuiltinPermissionDecision = granted
        ? Object.freeze({ outcome: "allowed", reasonCode: "builtin_allowed", resource, scope: action })
        : deniedFor(resource, this.deniedReasonCode);
      decisions.push(decision);
      if (!granted && shortCircuit) break;
    }
    return decisions;
  }
  #grants(state: BuiltinState, artifactScopes: readonly string[] = registeredArtifactActionPolicyActions()) {
    if (state.grants) return state.grants;
    if (!state.owner) return [];
    const scopes = effectivePolicyGroupScopes(deriveBasePolicyGroups(undefined, artifactScopes), "admin");
    return ["@fleet", ...Object.keys(state.repositoryOwners)].map((resource) => ({
      groupId: "admin",
      resource,
      userIds: [state.owner!.userId],
      scopes,
    }));
  }
  #readState(): BuiltinState {
    return this.#stateCache.read(this.#root);
  }
  #isCenter(token: string): boolean {
    return this.#readState().centerTokenHashes.includes(hashToken(token));
  }
  #assertCenterInState(state: BuiltinState, token: string): void {
    if (!state.centerTokenHashes.includes(hashToken(token)))
      throw Object.assign(new Error("Built-in center credential is invalid."), { code: "rbac_admin_unavailable" });
  }
  #assertCenter(token: string): void {
    this.#assertCenterInState(this.#readState(), token);
  }
  async #write(token: string, update: (state: BuiltinState) => BuiltinState): Promise<void> {
    const current = this.#readState();
    this.#assertCenterInState(current, token);
    this.#stateCache.write(this.#root, update(current));
  }
  #writeUnchecked(update: (state: BuiltinState) => BuiltinState): void {
    this.#stateCache.write(this.#root, update(this.#readState()));
  }
}
function boundedLifetime(seconds: number): number {
  return Math.max(
    builtinSessionLifetimeBounds.minimumSeconds,
    Math.min(builtinSessionLifetimeBounds.maximumSeconds, Math.floor(seconds)),
  );
}
function coveringResources(
  resource: AuthorizationResource,
  ancestors: readonly AuthorizationResource[],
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
