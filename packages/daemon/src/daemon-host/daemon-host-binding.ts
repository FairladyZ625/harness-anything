/** @daemon-transport-authority Transport-derived actor binding for local sessions and fleet nodes. */
import { actionDeclarations } from "@harness-anything/kernel";
import { hostCodedError } from "./daemon-host-errors.ts";
import { type RepoCellBinding } from "./repo-cell-types.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";
import type { RuntimeOperatorSession } from "./runtime-online-binding.ts";
import { authoritySessionFor } from "./authorization-provider.ts";
import { withWriterEpochFenceDescriptor, type WriterEpochFenceDescriptor } from "@harness-anything/storage";

export function localSystemBinding(
  _rootDir: string,
  executor: RepoCellBinding["actor"]["executor"] = null,
): RepoCellBinding {
  const ownerUid = process.getuid?.();
  // Named pipes do not expose a POSIX UID on Windows; use a stable Windows owner value there only.
  if (typeof ownerUid !== "number" && process.platform !== "win32")
    throw hostCodedError("credential_unavailable", "Local system binding requires a Unix socket owner boundary.");
  return defaultLocalBinding(ownerUid ?? 0, executor);
}

/** Daemon socket-owner authority for actions whose declaration keeps all writes outside a repository cell. */
export async function localSystemActionBinding(
  rootDir: string,
  kind: string,
  auth: DaemonAuthenticationContext,
  principalBinding: () => Promise<RepoCellBinding>,
): Promise<RepoCellBinding> {
  const declaration = actionDeclarations.find((candidate) => candidate.kind === kind);
  if (!declaration || declaration.residency.scope === "canonical")
    throw hostCodedError("authentication_required", `Action ${kind} requires an authenticated repository principal.`);
  const ownerUid = auth.unixSocketOwnerBoundary?.ownerUid;
  return isDaemonSocketOwner(auth) ? defaultLocalBinding(ownerUid!, null) : principalBinding();
}

export function isDaemonSocketOwner(auth: DaemonAuthenticationContext): boolean {
  const daemonUid = process.getuid?.(),
    ownerUid = auth.unixSocketOwnerBoundary?.ownerUid;
  return (
    auth.transportKind === "unix-socket" &&
    typeof ownerUid === "number" &&
    (typeof daemonUid === "number" ? ownerUid === daemonUid : process.platform === "win32" && ownerUid === 0)
  );
}

export function withDaemonWriterEpochFence(
  binding: RepoCellBinding,
  descriptor: WriterEpochFenceDescriptor,
): RepoCellBinding {
  if (binding.writerEpochFence) return binding;
  return {
    ...binding,
    writerEpoch: descriptor.epoch,
    withWriterEpochFence: <T>(operation: () => T) => withWriterEpochFenceDescriptor(descriptor, operation),
    writerEpochFence: descriptor,
  };
}

function defaultLocalBinding(ownerUid: number, executor: RepoCellBinding["actor"]["executor"]): RepoCellBinding {
  return {
    actor: { principal: { personId: `local-user-${ownerUid}` }, executor },
    daemonSocketOwner: true,
    source: "local",
  };
}

/** Bind daemon-global local actions when no repository exists to provide an authored RBAC projection. */
export function localDefaultBinding(
  auth: DaemonAuthenticationContext,
  executor: RepoCellBinding["actor"]["executor"] = null,
  replicaRead = false,
): RepoCellBinding {
  if (replicaRead && auth.replicaReadDenied)
    throw hostCodedError("authorization_denied", "The current session does not authorize this replica read.");
  const replicaPrincipal =
    replicaRead &&
    auth.replicaReadPrincipal &&
    (auth.replicaReadPrincipal.sessionExpiresAt === null || auth.replicaReadPrincipal.sessionExpiresAt > Date.now())
      ? auth.replicaReadPrincipal
      : undefined;
  if (replicaPrincipal) auth = { ...auth, oidcPrincipal: undefined };
  else if (auth.sessionUnavailable) throw auth.sessionUnavailable;
  else if (!auth.oidcPrincipal || auth.oidcPrincipal.expiresAt <= Date.now())
    throw hostCodedError(
      "authentication_required",
      "Sign in with the configured identity provider before performing this action.",
    );
  return withSessionEnvironment(
    {
      ...(auth.oidcPrincipal
        ? { actor: { principal: { personId: auth.oidcPrincipal.personId }, executor } }
        : { actor: { principal: { personId: replicaPrincipal!.personId }, executor } }),
      source: "local",
    },
    auth,
  );
}

/** Resolves a bound local session token, surfacing transient renewal unavailability instead of degrading to anonymous. */
export async function resolveBoundAccessToken(auth: DaemonAuthenticationContext): Promise<string | undefined> {
  if (auth.sessionUnavailable) throw auth.sessionUnavailable;
  return auth.localSessionAccessToken ? auth.localSessionAccessToken() : auth.oidcPrincipal?.accessToken;
}

/**
 * The cell-owned local binding for work the daemon performs without a request, such as settling a
 * migration-imported runtime session. It reuses the socket-owner local construction and carries the
 * current operator session plus the cell's default writer fence.
 */
export function localOperatorBinding(
  session: RuntimeOperatorSession,
  fence?: NonNullable<RepoCellBinding["writerEpochFence"]>,
): RepoCellBinding {
  const { daemonSocketOwner: _daemonSocketOwner, ...base } = defaultLocalBinding(process.getuid?.() ?? 0, null),
    binding: RepoCellBinding = {
      ...base,
      actor: { principal: { personId: session.personId }, executor: null },
      keycloakAuthorization: { session },
    };
  return fence === undefined ? binding : withDaemonWriterEpochFence(binding, fence);
}

function withSessionEnvironment(binding: RepoCellBinding, auth: DaemonAuthenticationContext): RepoCellBinding {
  return {
    ...binding,
    ...(auth.sessionEnvironment === undefined ? {} : { sessionEnvironment: auth.sessionEnvironment }),
    ...(auth.oidcPrincipal === undefined
      ? {}
      : {
          keycloakAuthorization: {
            session: authoritySessionFor({
              authority: auth.oidcPrincipal.authority,
              provider: auth.oidcPrincipal.provider,
              personId: auth.oidcPrincipal.personId,
              accessToken: auth.oidcPrincipal.accessToken,
              ...(auth.oidcPrincipal.azp === undefined ? {} : { azp: auth.oidcPrincipal.azp }),
              ...(auth.oidcPrincipal.scopes === undefined ? {} : { scopes: auth.oidcPrincipal.scopes }),
              ...(auth.localSessionAccessToken ? { currentAccessToken: auth.localSessionAccessToken } : {}),
            }),
          },
        }),
  };
}

/** Device admission identifies the source; each verified user token supplies action authority. */
function nodeUserBinding(auth: DaemonAuthenticationContext): RepoCellBinding {
  const node = auth.nodePrincipal,
    principal = auth.oidcPrincipal;
  if (!node?.nodeId || !principal || principal.expiresAt <= Date.now())
    throw hostCodedError("authentication_required", "Fleet ingress requires an active personal user session.");
  return withSessionEnvironment(
    {
      actor: { principal: { personId: principal.personId }, executor: null },
      source: { kind: "node", nodeId: node.nodeId },
      ...(auth.writerEpoch === undefined ? {} : { writerEpoch: auth.writerEpoch }),
      ...(auth.withWriterEpochFence ? { withWriterEpochFence: auth.withWriterEpochFence } : {}),
      ...(auth.writerEpochFence ? { writerEpochFence: auth.writerEpochFence } : {}),
    },
    auth,
  );
}

export async function binding(
  _rootDir: string,
  auth: DaemonAuthenticationContext,
  executor: RepoCellBinding["actor"]["executor"] = null,
  replicaRead = false,
): Promise<RepoCellBinding> {
  if (auth.transportKind === "fleet-tls") return nodeUserBinding(auth);
  if (replicaRead) return localDefaultBinding(auth, executor, true);
  return localDefaultBinding(auth, executor);
}
