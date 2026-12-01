import { keycloakTlsFailure } from "./keycloak-tls-error.ts";
import type { OidcLoginAuthority } from "@harness-anything/kernel";

export function clientFields(authority: OidcLoginAuthority): Record<string, string> {
  return {
    client_id: authority.clientId,
    ...(authority.clientSecret ? { client_secret: authority.clientSecret } : {}),
  };
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) throw coded("oidc_token_invalid", "Keycloak returned an invalid access token.");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

export function realmRoles(claims: Record<string, unknown>): readonly string[] {
  const access = claims.realm_access;
  if (!access || typeof access !== "object" || Array.isArray(access)) return [];
  const roles = (access as Record<string, unknown>).roles;
  return Array.isArray(roles) ? roles.filter((role): role is string => typeof role === "string") : [];
}

export function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) throw coded("oidc_response_invalid", `Keycloak omitted ${field}.`);
  return value;
}

export function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw coded("oidc_response_invalid", `Keycloak omitted ${field}.`);
  return value;
}

export function unavailable(message: string, cause?: unknown): Error {
  return (
    keycloakTlsFailure(cause) ??
    Object.assign(coded("oidc_session_unavailable", message), cause === undefined ? {} : { cause })
  );
}

export function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const transientTransportCodes = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const retryablePreResponseTransportCodes = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const DEFAULT_LOGIN_RETRY_ATTEMPTS = 4;
const DEFAULT_LOGIN_RETRY_BASE_DELAY_MS = 150;

/** Extracts a transient socket/TLS transport code while strictly excluding certificate and pin failures. */
export function extractTransientTransportCode(error: unknown): string | undefined {
  if (keycloakTlsFailure(error)) return undefined;
  let cause: unknown = error,
    depth = 0;
  while (cause !== undefined && depth < 5) {
    if (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string") {
      if (cause.code === "pin_mismatch" || cause.code === "keycloak_tls_certificate_error") return undefined;
      if (transientTransportCodes.has(cause.code)) return cause.code;
    }
    cause = cause instanceof Error ? cause.cause : undefined;
    depth += 1;
  }
  return undefined;
}

/** Recognizes Node fetch and TLS socket network failures so lifecycle callers can use their bounded waits. */
export function transientTransportFailure(error: unknown): boolean {
  return extractTransientTransportCode(error) !== undefined;
}

async function attemptLoginTransport<T>(
  operation: () => Promise<T>,
  attempt: number,
  maxAttempts: number,
): Promise<{ readonly done: true; readonly value: T } | { readonly done: false }> {
  try {
    return { done: true, value: await operation() };
  } catch (error) {
    const code = extractTransientTransportCode(error);
    if (code === undefined || !retryablePreResponseTransportCodes.has(code) || attempt >= maxAttempts) {
      if (attempt > 1 && code !== undefined && error instanceof Error) {
        (error as Error & { loginTransportAttempts?: number }).loginTransportAttempts = attempt;
      }
      throw error;
    }
    return { done: false };
  }
}

/**
 * Bounded idempotent retry for transient pre-response socket/TLS resets (such as EasyTier ECONNRESET)
 * during device-login discovery and authorization handshakes.
 */
export async function withBoundedLoginTransportRetry<T>(
  operation: () => Promise<T>,
  options: {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_LOGIN_RETRY_ATTEMPTS),
    baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_LOGIN_RETRY_BASE_DELAY_MS);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const outcome = await attemptLoginTransport(operation, attempt, maxAttempts);
    if (outcome.done) return outcome.value;
    const delayMs = baseDelayMs * 2 ** (attempt - 1);
    if (delayMs > 0)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
      });
  }
  throw new Error("Login transport retry loop exhausted unexpectedly.");
}
