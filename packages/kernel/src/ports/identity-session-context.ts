import type { AuthorizationProvider } from "./identity-provider-port.ts";
export interface IdentityAuthenticationContext {
  readonly transportKind: "unix-socket" | "fleet-tls";
  /** Principal established by the daemon's OIDC session service; never accepted from JSON-RPC payloads. */
  readonly oidcPrincipal?: {
    readonly provider: AuthorizationProvider;
    readonly personId: string;
    readonly subject: string;
    /** Token issued-to client and OAuth scopes established by online introspection. */
    readonly azp?: string;
    readonly scopes?: readonly string[];
    readonly expiresAt: number;
    readonly accessToken: string;
    readonly authority: {
      readonly url: string;
      /** External realm issuer when the identity provider serves tokens under a configured TLS listener distinct from loopback `url`. */
      readonly issuer?: string;
      /** Public CA root selected by the invitation; retained across worker boundaries for authority TLS requests. */
      readonly certificate?: string;
      readonly servername?: string;
    };
  };
  /** Resolves the bound local login token at use time; never supplied by a fleet client. */
  readonly localSessionAccessToken?: () => Promise<string>;
  /** Daemon-owned identity for an unreachable renewal, usable only in a server-selected edge replica read. */
  readonly replicaReadPrincipal?: { readonly personId: string; readonly sessionExpiresAt: number | null };
  /** Current replica-read request's session was rejected or had reached its local deadline. */
  readonly replicaReadDenied?: boolean;
  /** Transient identity-provider renewal failure for a still-valid local session; callers must not degrade to anonymous. */
  readonly sessionUnavailable?: Error & { readonly code?: string };
  /** Center service authority for evaluating a person who holds no token here; attached by the host only. */
  readonly keycloakCenter?: (rejectedAccessToken?: string) => Promise<{
    readonly url: string;
    readonly realm: string;
    readonly clientId: string;
    readonly certificate?: string;
    readonly servername?: string;
    readonly accessToken: string;
    readonly provider: AuthorizationProvider;
  }>;
  /** The authenticated node and its owner from the center node registry; never accepted from a fleet frame. */
  readonly nodePrincipal?: { readonly nodeId: string; readonly personId: string };
  /** Transient fleet credential, consumed by the center's online introspection, never action data. */
  readonly humanAccessToken?: string;
  /** Center-selected clients for invitation-bound sessions; never accepted from a fleet payload. */
  readonly fleetExpectedAzps?: readonly { readonly clientId: string; readonly personId?: string }[];
  /** Server-verified owner identity used only by the Fleet replica admission path. */
  readonly fleetReplicaPrincipal?: {
    readonly nodeId: string;
    readonly personId: string;
    readonly expiresAt: number;
  };
}
