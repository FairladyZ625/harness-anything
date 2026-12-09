import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { defaultAssets } from "@harness-anything/preset/internal/preset-resolver-common";
import * as authorizationAdapter from "@harness-anything/authorization/keycloak";
import {
  BuiltinIdentityManagement,
  BuiltinIdentitySession,
  BuiltinPolicyAdapter,
  userRootFromBuiltinUrl,
} from "@harness-anything/authorization/builtin";
import {
  artifactActionPoliciesByKind,
  normalizeHistoricalVerticalDocument,
  readDaemonRegistry,
  type AuthorizationProvider,
} from "@harness-anything/kernel";
import { decodeVerticalDefinition, parseVerticalDeclarationDocument } from "@harness-anything/kernel/schemas";

export const authorizationUnavailableFailure = authorizationAdapter.authorizationUnavailableFailure,
  isAuthorizationTransportFailure = authorizationAdapter.isAuthorizationTransportFailure,
  AUTHORIZATION_ADMIN_REJECTED_CODE = authorizationAdapter.AUTHORIZATION_ADMIN_REJECTED_CODE,
  AUTHORIZATION_EVALUATION_MISSING_CODE = authorizationAdapter.AUTHORIZATION_EVALUATION_MISSING_CODE,
  AUTHORIZATION_UNAVAILABLE_CODE = authorizationAdapter.AUTHORIZATION_UNAVAILABLE_CODE;
export const AUTHORITY_REALM_FIELD = authorizationAdapter.AUTHORITY_REALM_FIELD,
  AUTHORITY_CLIENT_ID_FIELD = authorizationAdapter.AUTHORITY_CLIENT_ID_FIELD,
  AUTHORITY_CLIENT_SECRET_FIELD = authorizationAdapter.AUTHORITY_CLIENT_SECRET_FIELD,
  AUTHORITY_REALMS_PATH = authorizationAdapter.AUTHORITY_REALMS_PATH,
  AUTHORITY_CENTER_CALLBACK_FIELD = authorizationAdapter.AUTHORITY_CENTER_CALLBACK_FIELD;

export const authoritySessionFor = authorizationAdapter.authoritySessionFor,
  authorityForIssuer = authorizationAdapter.authorityForIssuer,
  centerCredentialFor = authorizationAdapter.centerCredentialFor,
  centerSessionFor = authorizationAdapter.centerSessionFor,
  interactiveAuthorityFor = authorizationAdapter.interactiveAuthorityFor;

/** Default implementation selection. Only process/service composition roots import this module. */
export type AuthorizationProviderConfig = authorizationAdapter.AuthorizationPolicyAdapterConfig & {
  readonly mode?: "builtin" | "managed" | "external";
  readonly userRoot?: string;
  readonly certificate?: string;
  readonly servername?: string;
};

export const createAuthorizationProvider = (
  config: AuthorizationProviderConfig,
  fetchPort: typeof fetch = authorizationFetch(config),
  refreshAdminAccessToken?: (rejectedAccessToken: string) => Promise<string>,
): AuthorizationProvider => {
  const userRoot = config.userRoot ?? userRootFromBuiltinUrl(config.url);
  // An explicit external/managed selection is authoritative even when a stale
  // builtin:// URL is still present in a caller's config object.  The URL is
  // only an implicit builtin selector for the default (mode omitted) path.
  return config.mode === "builtin" || (config.mode === undefined && userRoot)
    ? new BuiltinPolicyAdapter({
        userRoot: userRoot ?? process.env.HARNESS_USER_ROOT ?? process.cwd(),
        readArtifactActionScopes: readArtifactActionScopes(userRoot ?? process.env.HARNESS_USER_ROOT ?? process.cwd()),
      })
    : new authorizationAdapter.AuthorizationPolicyAdapter(config, fetchPort, refreshAdminAccessToken);
};
export const identityLoginAttributes = authorizationAdapter.identityLoginAttributes,
  identityLoginMappers = authorizationAdapter.identityLoginMappers;

import type { IdentitySessionPort, OidcSessionPorts } from "@harness-anything/kernel";
import {
  hasAnyFleetEdgeConfig,
  readFleetEdgeConfigForRoot,
  resolveFleetEdgeRepoIdForRoot,
} from "./client/fleet-edge-config.ts";

import { oidcCenterSelections } from "./oidc-center-selection.ts";
import { errorMessageWithCause } from "./error-cause.ts";
import {
  authorizationFetch,
  fetchWithTlsCa,
  probeSystemCaTrust,
  rootCaFromCertificateChain,
  systemCaCertificates,
} from "./tls-ca-certificate.ts";
export function daemonOidcCenterSelections(userRoot: string) {
  return oidcCenterSelections(userRoot, {
    partitionField: AUTHORITY_REALM_FIELD,
    clientField: AUTHORITY_CLIENT_ID_FIELD,
    secretField: AUTHORITY_CLIENT_SECRET_FIELD,
  });
}
export type DaemonIdentitySessionPorts = Partial<OidcSessionPorts> & {
  readonly reportFleetDeviceLogin?: authorizationAdapter.IdentitySessionService extends never
    ? never
    : ConstructorParameters<typeof authorizationAdapter.IdentitySessionService>[1]["reportFleetDeviceLogin"];
  readonly readFleetLoginAuthorityClient?: authorizationAdapter.IdentitySessionService extends never
    ? never
    : ConstructorParameters<typeof authorizationAdapter.IdentitySessionService>[1]["readFleetLoginAuthorityClient"];
};
export function createIdentitySession(userRoot: string, ports: DaemonIdentitySessionPorts = {}): IdentitySessionPort {
  const { reportFleetDeviceLogin, readFleetLoginAuthorityClient, ...oidcPorts } = ports;
  const mode = readProviderMode(userRoot);
  const external = new authorizationAdapter.IdentitySessionService(
    userRoot,
    {
      centers: oidcCenterSelections(userRoot, {
        partitionField: AUTHORITY_REALM_FIELD,
        clientField: AUTHORITY_CLIENT_ID_FIELD,
        secretField: AUTHORITY_CLIENT_SECRET_FIELD,
      }),
      readFleetEdgeConfig: (target: string) => readFleetEdgeConfigForRoot(userRoot, target),
      reportFleetDeviceLogin:
        reportFleetDeviceLogin ??
        (async () => {
          throw new Error("Fleet edge device login transport is not wired.");
        }),
      readFleetLoginAuthorityClient:
        readFleetLoginAuthorityClient ??
        (async () => {
          throw new Error("Fleet edge login authority transport is not wired.");
        }),
      errorMessageWithCause,
      fetchWithTlsCa,
      probeSystemCaTrust,
      rootCaFromCertificateChain,
      systemCaCertificates,
    },
    oidcPorts,
  );
  return mode === "builtin"
    ? new BuiltinIdentitySession(
        userRoot,
        readArtifactActionScopes(userRoot),
        external,
        (target) =>
          resolveFleetEdgeRepoIdForRoot(userRoot, target) !== null &&
          readFleetEdgeConfigForRoot(userRoot, target) !== null,
      )
    : external;
}

import { runProcessText, runProcessTextAsync, runProcessExitAsync } from "./process-port.ts";
import { mapListenerBindError, validateCertificateNames } from "./tls-listener-admission.ts";
import { managedRbacReceiptJournal } from "./access-admin-state.ts";
export function managedListenerProblem(userRoot: string) {
  return authorizationAdapter.managedListenerProblem(userRoot, validateCertificateNames);
}
export function createIdentityManagement(
  userRoot: string,
  ports: Partial<authorizationAdapter.IdentityManagementPorts> = {},
) {
  const mode = readProviderMode(userRoot);
  const journal = managedRbacReceiptJournal(userRoot);
  const managed = new authorizationAdapter.IdentityManagementService(
    userRoot,
    { runProcessText, runProcessTextAsync, runProcessExitAsync, mapListenerBindError, validateCertificateNames },
    {
      readArtifactActionScopes: readArtifactActionScopes(userRoot),
      auditLegacyRoleMigration: (receipt) => journal.append(JSON.stringify(receipt)),
      ...ports,
    },
  );
  return mode === "builtin" ? new BuiltinIdentityManagement(userRoot, managed) : managed;
}

/**
 * Policy sync runs outside the writer process, so it rebuilds the runtime Artifact scope inventory
 * from the accepted canonical declarations: the bundled default plus each registered repository's
 * materialized vertical.json. The writer's process-local registry is never assumed to be visible.
 */
export function readArtifactActionScopes(userRoot: string): () => Promise<readonly string[]> {
  return async () => {
    const readDefinition = (file: string) => {
        const raw = JSON.parse(readFileSync(file, "utf8")) as unknown,
          envelope =
            raw !== null && typeof raw === "object" && "schema" in raw && "definition" in raw
              ? (raw as { readonly schema?: unknown; readonly definition?: unknown })
              : null;
        // The accepted declaration reaches this policy sync as the same materialized document the
        // canonical reader consumes. Historical retired defaults are normalized by that shared read
        // path; rejecting them only here made a readable declaration fail the daemon's whole start.
        return envelope?.schema === "repository-vertical-declaration/v1"
          ? parseVerticalDeclarationDocument(normalizeHistoricalVerticalDocument(raw)).definition
          : decodeVerticalDefinition(raw);
      },
      seed = readDefinition(path.join(defaultAssets, "vertical.json")),
      repos = readDaemonRegistry({ userRoot }).repos.filter(
        (repo): repo is typeof repo & { readonly canonicalRoot: string } => repo.canonicalRoot !== null,
      ),
      // One view per registered repository. A repository that has not materialized a declaration
      // falls back to the bundled seed; a repository that has one owns its own active/retired state.
      views = repos.length
        ? repos.map((repo) => {
            const file = [
              path.join(repo.canonicalRoot, "vertical.json"),
              path.join(repo.canonicalRoot, "harness", "vertical.json"),
            ].find((candidate) => existsSync(candidate));
            return file === undefined ? seed : readDefinition(file);
          })
        : [seed],
      seedByKind = artifactActionPoliciesByKind(seed),
      viewMaps = views.map((view) => artifactActionPoliciesByKind(view)),
      kinds = new Set([...seedByKind.keys(), ...viewMaps.flatMap((map) => [...map.keys()])]),
      byKind = new Map<string, readonly string[]>();
    for (const kind of kinds) {
      let active: readonly string[] | null = null,
        retired: readonly string[] | null = null;
      for (const map of viewMaps) {
        const scopes = map.get(kind) ?? seedByKind.get(kind);
        if (scopes === undefined) continue;
        if (scopes.includes(`${kind}/import`)) {
          active = scopes;
          break;
        }
        retired ??= scopes;
      }
      // A kind stays grantable if any repository keeps it active; only an all-retired set removes
      // import. Registration order can never let one repository revoke another's active kind (F8).
      if (active !== null) byKind.set(kind, active);
      else if (retired !== null) byKind.set(kind, retired);
    }
    return [...byKind.values()].flat().sort();
  };
}
export function readProviderMode(userRoot: string): "builtin" | "managed" | "external" | "legacy" {
  const file = path.join(userRoot, "rbac", "config.json");
  // A pre-provider edge root has no selector but carries its durable fleet binding. Keep
  // resolving that root through the Identity implementation until the operator writes an
  // explicit mode; a brand-new local root remains builtin by default.
  if (!existsSync(file))
    return hasAnyFleetEdgeConfig(userRoot) ||
      existsSync(path.join(userRoot, "rbac", "oidc-session.json")) ||
      existsSync(path.join(userRoot, "rbac", "oidc-sessions")) ||
      existsSync(path.join(userRoot, "rbac", "oidc-centers"))
      ? "legacy"
      : "builtin";
  try {
    const config = JSON.parse(readFileSync(file, "utf8")) as { readonly mode?: unknown };
    return config.mode === "builtin" || config.mode === "managed" || config.mode === "external"
      ? config.mode
      : "legacy";
  } catch {
    return "legacy";
  }
}
