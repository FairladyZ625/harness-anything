import type * as AccessStatus from "../domain/access-status.ts";
import type * as AuthorizationReceipt from "../domain/receipt-frame.ts";
import type {
  PruneExpiredExecutionClientsOptions,
  PruneExpiredExecutionClientsReceipt,
  RuntimeExecutionPrincipal,
} from "./runtime-execution-credential.ts";
import type { AuthorizationResource } from "../domain/policy-groups.ts";
import type { PolicyGroup } from "../domain/policy-groups.ts";

export interface AuthorizationPolicyGroup extends PolicyGroup {
  readonly displayName: string;
}

export interface AuthorizationGrant {
  readonly groupId: string;
  readonly resource: string;
  readonly userIds: readonly string[];
}

export interface AuthorizationCredentialCapabilities {
  readonly changeOwn: boolean;
  readonly resetOthers: boolean;
}

export interface AuthorizationNode {
  readonly nodeId: string;
  readonly personId: string;
  readonly systemName: string;
  readonly displayName: string;
  readonly platform: string;
  readonly registeredAt: string;
  readonly state: AccessStatus.AuthorizationNodeState;
  readonly revision: number;
  readonly revocation: "complete" | "pending";
  readonly limits?: import("../domain/device-authorization-limits.ts").DeviceAuthorizationLimits;
}

export interface AuthorizationPermissionDecision {
  readonly outcome: AuthorizationReceipt.AuthorizationDecision["outcome"];
  readonly reasonCode: string;
  readonly resource: string;
  readonly scope: string;
}

export interface AuthorizationPolicyAdministrationPort {
  readonly sessionLifetimeBounds: {
    readonly defaultSeconds: number;
    readonly minimumSeconds: number;
    readonly maximumSeconds: number;
  };
  readonly readSessionLifetime: (token: string) => Promise<number>;
  readonly writeSessionLifetime: (token: string, seconds: number) => Promise<void>;
  readonly syncBasePolicy: (
    adminAccessToken: string,
  ) => Promise<{ readonly scopeCount: number; readonly groupCount: number }>;
  readonly validatePolicyGroups: (groups: readonly PolicyGroup[]) => void;
  readonly syncLoginClients: (adminAccessToken: string) => Promise<void>;
  readonly readPolicyGroups: (adminAccessToken: string) => Promise<readonly AuthorizationPolicyGroup[]>;
  readonly writePolicyGroup: (
    adminAccessToken: string,
    group: AuthorizationPolicyGroup,
    current: AuthorizationPolicyGroup | undefined,
  ) => Promise<void>;
  readonly deletePolicyGroup: (adminAccessToken: string, groupId: string) => Promise<void>;
  readonly readGrants: (adminAccessToken: string) => Promise<readonly AuthorizationGrant[]>;
  readonly writeGrant: (
    adminAccessToken: string,
    grant: AuthorizationGrant,
    scopes: readonly string[],
  ) => Promise<void>;
  readonly claimRepositoryOwner: (adminAccessToken: string, repoId: string, personId: string) => Promise<void>;
  readonly materializeGrants: (adminAccessToken: string, groupIds?: ReadonlySet<string>) => Promise<void>;
}

export interface AuthorizationIdentityDirectoryPort {
  /** Identity-provider credential operations available through the daemon's trusted management boundary. */
  readonly credentialCapabilities: AuthorizationCredentialCapabilities;
  readonly writePasswordCredential: (adminAccessToken: string, personId: string, password: string) => Promise<void>;
  readonly readPeople: (
    adminAccessToken: string,
  ) => Promise<readonly { readonly userId: string; readonly personId: string; readonly username: string }[]>;
  readonly findUserId: (adminAccessToken: string, personId: string) => Promise<string | undefined>;
  readonly readPersonTeams: (adminAccessToken: string, personId: string) => Promise<readonly string[]>;
  readonly readTeam: (
    adminAccessToken: string,
    teamId: string,
  ) => Promise<{ readonly id: string; readonly name: string }>;
  readonly readTeams: (adminAccessToken: string) => Promise<readonly { readonly id: string; readonly name: string }[]>;
  readonly readTeamMembers: (adminAccessToken: string, teamId: string) => Promise<readonly string[]>;
  readonly createTeam: (adminAccessToken: string, name: string) => Promise<void>;
  readonly updateTeam: (adminAccessToken: string, teamId: string, name: string) => Promise<void>;
  readonly deleteTeam: (adminAccessToken: string, teamId: string) => Promise<void>;
  readonly setTeamMember: (adminAccessToken: string, teamId: string, userId: string, held: boolean) => Promise<void>;
}

export interface AuthorizationNodeCredentialPort {
  readonly readNodes: (adminAccessToken: string) => Promise<readonly AuthorizationNode[]>;
  readonly readNode: (adminAccessToken: string, nodeId: string) => Promise<AuthorizationNode | undefined>;
  readonly createNode: (
    adminAccessToken: string,
    registration: Pick<AuthorizationNode, "nodeId" | "personId"> &
      Partial<Pick<AuthorizationNode, "systemName" | "displayName" | "platform" | "registeredAt">>,
    secret: string,
  ) => Promise<void>;
  readonly writeNode: (adminAccessToken: string, node: AuthorizationNode) => Promise<void>;
  /** Repairs the managed node's default consent scope when an earlier scope promotion was interrupted. */
  readonly ensureManagedNodeConsentScope?: (adminAccessToken: string, nodeId: string) => Promise<void>;
  readonly rotateNodeCredential: (adminAccessToken: string, node: AuthorizationNode, secret: string) => Promise<void>;
  readonly deleteNode: (adminAccessToken: string, nodeId: string) => Promise<void>;
  readonly revokeNode: (adminAccessToken: string, node: AuthorizationNode) => Promise<void>;
  readonly transferNode: (adminAccessToken: string, node: AuthorizationNode, previousPersonId: string) => Promise<void>;
  readonly revokeNodes: (adminAccessToken: string, nodes: readonly AuthorizationNode[]) => Promise<void>;
  readonly revokeNodeConsent: (adminAccessToken: string, nodeId: string, personId?: string) => Promise<void>;
  readonly authenticateNode: (nodeId: string, credential: string) => Promise<boolean>;
}

export interface AuthorizationDecisionPort {
  readonly authorize: (input: {
    readonly userAccessToken: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }) => Promise<AuthorizationPermissionDecision>;
  readonly authorizeBatch?: (input: {
    readonly userAccessToken: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }) => Promise<readonly AuthorizationPermissionDecision[]>;
  readonly authorizePerson: (input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly resource: AuthorizationResource;
    readonly resourceAncestors?: readonly AuthorizationResource[];
  }) => Promise<AuthorizationPermissionDecision>;
  readonly authorizePersonBatch?: (input: {
    readonly adminAccessToken: string;
    readonly personId: string;
    readonly action: string;
    readonly targets: readonly {
      readonly resource: AuthorizationResource;
      readonly resourceAncestors?: readonly AuthorizationResource[];
    }[];
    readonly shortCircuit?: boolean;
  }) => Promise<readonly AuthorizationPermissionDecision[]>;
  readonly validateUserAccessToken: (token: string, personId: string) => Promise<boolean>;
}

/** Dispatch credentials use the same identity authority as repository authorization. */
export interface AuthorizationExecutionCredentialPort {
  readonly issueExecutionCredential: (
    adminAccessToken: string,
    principal: RuntimeExecutionPrincipal,
  ) => Promise<string>;
  readonly authenticateExecutionCredential: (
    adminAccessToken: string,
    credential: string,
  ) => Promise<RuntimeExecutionPrincipal>;
  readonly readExecutionPrincipal: (
    adminAccessToken: string,
    dispatchId: string,
    options?: {
      readonly hostSettlement?: boolean;
      readonly hostSettlementFallback?: RuntimeExecutionPrincipal;
    },
  ) => Promise<RuntimeExecutionPrincipal>;
  readonly revokeExecutionCredential?: (
    adminAccessToken: string,
    dispatchId: string,
    options?: { readonly nowMs?: number },
  ) => Promise<void>;
  readonly pruneExpiredExecutionClients?: (
    adminAccessToken: string,
    options?: PruneExpiredExecutionClientsOptions,
  ) => Promise<PruneExpiredExecutionClientsReceipt>;
}

/** Online identity capabilities, bound by the trusted process composition root. */
export type AuthorizationProvider = AuthorizationPolicyAdministrationPort &
  AuthorizationIdentityDirectoryPort &
  AuthorizationNodeCredentialPort &
  AuthorizationDecisionPort &
  AuthorizationExecutionCredentialPort & {
    readonly policyRef: string;
    readonly authority: string;
    readonly deniedReasonCode: string;
    /** Optional test/transport rebinding seam for providers whose HTTP client is immutable. */
    readonly withFetchPort?: (fetchPort: typeof fetch) => AuthorizationProvider;
  };
