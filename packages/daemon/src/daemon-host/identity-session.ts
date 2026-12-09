import type { IdentitySessionPort, OidcSessionPorts } from "@harness-anything/kernel";
import {
  AUTHORITY_CLIENT_ID_FIELD,
  createIdentitySession as createBaseIdentitySession,
} from "./authorization-provider.ts";
import { readFleetLoginAuthorityClient, reportFleetDeviceLogin } from "./fleet/peer.ts";

export function createIdentitySession(userRoot: string, ports: Partial<OidcSessionPorts> = {}): IdentitySessionPort {
  return createBaseIdentitySession(userRoot, {
    ...ports,
    reportFleetDeviceLogin,
    readFleetLoginAuthorityClient: (target) =>
      readFleetLoginAuthorityClient({ ...target, authorityClientField: AUTHORITY_CLIENT_ID_FIELD }),
  });
}
