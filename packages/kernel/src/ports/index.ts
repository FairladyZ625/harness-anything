// Curated port surface. artifact-store-writer.ts is deliberately absent:
// the write seam is flusher-only and must not be reachable from here.
export { authorizeWithAuthority, authorizationPort } from "./authorization-port.ts";
export type { AuthorizationAuthority, AuthorizationContext, AuthorizationPort } from "./authorization-port.ts";

export { ArtifactStore } from "./artifact-store.ts";

export { VcsCommandError } from "./version-control-system.ts";

export type {
  AuthorizationProvider,
  AuthorizationPolicyAdministrationPort,
  AuthorizationIdentityDirectoryPort,
  AuthorizationNodeCredentialPort,
  AuthorizationDecisionPort,
  AuthorizationExecutionCredentialPort,
  AuthorizationPermissionDecision,
  AuthorizationNode,
  AuthorizationGrant,
  AuthorizationPolicyGroup,
  AuthorizationCredentialCapabilities,
} from "./identity-provider-port.ts";

export type { IdentitySessionPort } from "./identity-session-port.ts";
export type { IdentityAuthenticationContext } from "./identity-session-context.ts";
export type {
  DeviceLoginRequest,
  OidcLoginAuthority,
  OidcSessionPorts,
  OidcSessionStorePort,
  StoredSession,
  FleetDeviceLoginNotice,
} from "./identity-session-contracts.ts";

export type {
  AccessAdminRequest,
  ManagedRbacRequest,
  ManagedRbacListener,
  CertificateMode,
  IdentityManagementPort,
} from "./identity-management-port.ts";
export * from "./canonical-document-claims.ts";
export * from "./canonical-event-store.ts";
export * from "./canonical-event-validation.ts";
export * from "./decision-projection-model.ts";
export * from "./projection-contracts.ts";
export * from "./projection-reads.ts";
export * from "./projection-types.ts";
export * from "./task-event-store.ts";
export * from "./task-projection.ts";
export * from "./version-control-system.ts";

export { runtimeExecutionLifetimeMs, executionCredentialRejected } from "./runtime-execution-credential.ts";
export type {
  ExecutionCredentialRejectionContext,
  PruneExpiredExecutionClientsOptions,
  PruneExpiredExecutionClientsReceipt,
  RuntimeExecutionPrincipal,
} from "./runtime-execution-credential.ts";

export type { EntityDeclarationState, EntityDeclarationReadQuery } from "./entity-declarations.ts";
export * from "./canonical-event-page.ts";
