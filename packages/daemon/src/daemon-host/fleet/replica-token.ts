import { AUTHORITY_REALM_FIELD, AUTHORITY_CLIENT_ID_FIELD, AUTHORITY_REALMS_PATH } from "../authorization-provider.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { consumeKnownError, type OidcLoginAuthority } from "@harness-anything/kernel";
import { fetchWithTlsCa } from "../tls-ca-certificate.ts";
import { systemCaCertificates } from "../tls-ca-certificate.ts";
import { readFleetLoginAuthorityClient } from "./peer.ts";
import type { FleetEdgeConfig } from "../client/fleet-edge-config.ts";

type ReplicaAccessConfig = Pick<
  FleetEdgeConfig,
  | "host"
  | "port"
  | "caPath"
  | "servername"
  | "loginUrl"
  | "loginRealm"
  | "loginServername"
  | "loginCertificate"
  | "spkiSha256"
  | "nodeId"
  | "credential"
> & { readonly spkiPinOnly?: boolean };

export type FleetReplicaAccessTokenReader = ((rejectedAccessToken?: string) => Promise<string | undefined>) & {
  readonly onCenterError: (error: unknown) => void;
};

/** Creates a reader for replica admission, preferring the current user session and falling back to node identity. */
export function createFleetReplicaAccessTokenReader(input: {
  readonly config: ReplicaAccessConfig;
  readonly configDir: string;
  readonly readUserAccessToken: (rejectedAccessToken?: string) => Promise<string | undefined>;
  readonly preferMachineToken?: boolean;
}): FleetReplicaAccessTokenReader {
  let replicaLoginAuthority: OidcLoginAuthority | null | undefined,
    lastUserToken: string | null = null,
    rejectedUserToken: string | null = null;
  const callable = (async (rejectedAccessToken?: string): Promise<string | undefined> => {
    const rejectedToken = rejectedAccessToken ?? rejectedUserToken ?? undefined;
    if (!input.preferMachineToken) {
      let userToken: string | undefined;
      try {
        userToken = await input.readUserAccessToken(rejectedToken);
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? (error as { readonly code?: unknown }).code
            : undefined;
        if (
          rejectedToken !== undefined ||
          (code !== "authentication_required" && code !== "human_confirmation_required")
        )
          throw error;
        consumeKnownError(error);
      }
      if (userToken && userToken !== rejectedUserToken) {
        lastUserToken = userToken;
        return userToken;
      }
      if (rejectedToken !== undefined)
        throw Object.assign(
          new Error("The center rejected the personal access token and renewal produced no new token."),
          {
            code: "human_confirmation_required",
          },
        );
    }
    lastUserToken = null;
    if (replicaLoginAuthority === undefined) {
      const centerAuthority =
        input.config.loginUrl && (!input.config.loginRealm || input.config.spkiSha256)
          ? await readFleetLoginAuthorityClient({
              hostname: input.config.host,
              port: input.config.port,
              ca: readFileSync(
                path.isAbsolute(input.config.caPath)
                  ? input.config.caPath
                  : path.resolve(input.configDir, input.config.caPath),
              ),
              ...(input.config.servername ? { servername: input.config.servername } : {}),
              ...(input.config.spkiSha256 ? { spkiSha256: input.config.spkiSha256 } : {}),
              ...(input.config.spkiPinOnly ? { spkiPinOnly: true } : {}),
              nodeId: input.config.nodeId,
              credential: input.config.credential,
              authorityClientField: AUTHORITY_CLIENT_ID_FIELD,
            })
          : null;
      replicaLoginAuthority = resolveFleetReplicaAuthority(input.config, centerAuthority);
    }
    const loginAuthority = replicaLoginAuthority;
    if (!loginAuthority) return undefined;
    return requestFleetReplicaToken({
      ...loginAuthority,
      nodeId: input.config.nodeId,
      credential: input.config.credential,
      ca: loginAuthority.certificate ?? input.config.loginCertificate ?? systemCaCertificates(),
      ...(input.config.loginServername ? { servername: input.config.loginServername } : {}),
    });
  }) as (() => Promise<string | undefined>) & {
    onCenterError: (error: unknown) => void;
  };
  callable.onCenterError = (error: unknown) => {
    const code =
      typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : null;
    if (
      code === "ECONNREFUSED" ||
      code === "ETIMEDOUT" ||
      code === "ENOTFOUND" ||
      code === "EHOSTUNREACH" ||
      code === "ENETUNREACH"
    )
      return;
    if (code !== "human_confirmation_required" && code !== "authentication_required") return;
    if (lastUserToken !== null && input.config.loginUrl) {
      rejectedUserToken = lastUserToken;
    } else if (lastUserToken === null) {
      rejectedUserToken = null;
    }
  };
  return callable;
}

/** Resolves the machine-token authority while repairing configs written before loginRealm existed. */
export function resolveFleetReplicaAuthority(
  config: Pick<FleetEdgeConfig, "loginUrl" | "loginRealm" | "nodeId" | "loginCertificate" | "loginServername">,
  centerAuthority: OidcLoginAuthority | null,
): OidcLoginAuthority | null {
  if (!config.loginUrl) return null;
  const clientIdentifier = `harness-node-${config.nodeId}`;
  if (!config.loginRealm)
    return centerAuthority?.[AUTHORITY_CLIENT_ID_FIELD] === clientIdentifier ? centerAuthority : null;
  return {
    url: config.loginUrl,
    [AUTHORITY_REALM_FIELD]: config.loginRealm,
    [AUTHORITY_CLIENT_ID_FIELD]: clientIdentifier,
    ...(config.loginCertificate ? { certificate: config.loginCertificate } : {}),
    ...(config.loginServername ? { servername: config.loginServername } : {}),
  };
}

export async function requestFleetReplicaToken(
  input: {
    readonly url: string;
    readonly [AUTHORITY_REALM_FIELD]: string;
    readonly nodeId: string;
    readonly credential: string;
    readonly ca: string | readonly string[];
    readonly servername?: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const authority = new URL(input.url);
  if (authority.protocol !== "https:" || authority.username !== "" || authority.password !== "")
    throw Object.assign(new Error("The Fleet identity authority must be HTTPS without embedded credentials."), {
      code: "fleet_replica_token_unavailable",
    });
  const endpoint = `${authority.toString().replace(/\/$/u, "")}/${AUTHORITY_REALMS_PATH}/${encodeURIComponent(input[AUTHORITY_REALM_FIELD])}/protocol/openid-connect/token`,
    response = await fetchWithTlsCa(
      fetcher,
      input.ca,
      endpoint,
      {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: `harness-node-${input.nodeId}`,
          client_secret: input.credential,
        }),
        signal: AbortSignal.timeout(10_000),
      },
      input.servername,
    );
  if (!response.ok)
    throw Object.assign(
      new Error(`The Fleet identity authority rejected the node credential (HTTP ${response.status}).`),
      { code: "fleet_replica_token_unavailable" },
    );
  const payload = (await response.json()) as { readonly access_token?: unknown };
  if (typeof payload.access_token !== "string" || payload.access_token.length === 0)
    throw Object.assign(new Error("The Fleet identity authority returned no access token."), {
      code: "fleet_replica_token_unavailable",
    });
  return payload.access_token;
}
