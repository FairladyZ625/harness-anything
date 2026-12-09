/** Provider-specific transport sentinel decoding kept inside the authorization adapter. */
export const AUTHORIZATION_UNAVAILABLE_CODE = "keycloak_unavailable" as const;
export const AUTHORIZATION_EVALUATION_MISSING_CODE = "keycloak_evaluation_missing" as const;
export const AUTHORIZATION_ADMIN_REJECTED_CODE = "keycloak_admin_rejected" as const;
export const AUTHORITY_REALM_FIELD = "realm" as const;
export const AUTHORITY_CLIENT_ID_FIELD = "clientId" as const;
export const AUTHORITY_CLIENT_SECRET_FIELD = "clientSecret" as const;
export const AUTHORITY_REALMS_PATH = "realms" as const;
export const AUTHORITY_CENTER_CALLBACK_FIELD = "keycloakCenter" as const;

export function isAuthorizationTransportFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { readonly code?: unknown }).code,
    status = (error as { readonly status?: unknown }).status,
    name = (error as { readonly name?: unknown }).name,
    message = (error as { readonly message?: unknown }).message;
  if (code === "daemon_error") return true;
  if (typeof status === "number" && status >= 500 && status <= 599) return true;
  if (
    typeof code === "string" &&
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH"].includes(code)
  )
    return true;
  if (typeof code === "string") return false;
  if (name === "AbortError" || (typeof message === "string" && message === "fetch failed")) return true;
  const cause = (error as { readonly cause?: unknown }).cause;
  return cause !== undefined && cause !== error && isAuthorizationTransportFailure(cause);
}

export function authorizationUnavailableFailure(error: unknown, phase: string): Error {
  return Object.assign(
    new Error(
      `The daemon could not reach the identity authority while ${phase} ` +
        "(the daemon may still be starting its managed identity services), so the request was not applied. " +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    ),
    { code: AUTHORIZATION_UNAVAILABLE_CODE },
  );
}
