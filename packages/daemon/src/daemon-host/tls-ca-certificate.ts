import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity, connect as tlsConnect, getCACertificates } from "node:tls";
import { Agent } from "undici";

const pemCertificate = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;

function certificatesIn(value: string): X509Certificate[] {
  const blocks = [...value.matchAll(pemCertificate)].map(([block]) => new X509Certificate(block!)),
    remainder = value.replace(pemCertificate, "").trim();
  if (blocks.length === 0 || remainder !== "") throw new TypeError("Expected PEM certificate material.");
  return blocks;
}

function isSelfSignedRoot(certificate: X509Certificate): boolean {
  return certificate.ca && certificate.subject === certificate.issuer && certificate.verify(certificate.publicKey);
}

/** Invite trust material is a CA root, never a listener leaf certificate. */
export function normalizeRootCaCertificate(value: string): string {
  const certificates = certificatesIn(value);
  if (certificates.length !== 1 || !isSelfSignedRoot(certificates[0]!))
    throw new TypeError("Expected one self-signed CA root certificate.");
  return certificates[0]!.toString();
}

/** Extract the root that signs the first (listener leaf) certificate in a configured PEM chain. */
export function rootCaFromCertificateChain(value: string, now = Date.now()): string | undefined {
  if (value.trim() === "") return undefined;
  const certificates = certificatesIn(value),
    root = certificates.find(isSelfSignedRoot);
  if (!root) return undefined;
  let current = certificates[0]!;
  const visited = new Set<X509Certificate>();
  const validAtCurrentTime = (certificate: X509Certificate): boolean =>
    Date.parse(certificate.validFrom) <= now && now <= Date.parse(certificate.validTo);
  if (!validAtCurrentTime(current)) return undefined;
  while (current.raw.compare(root.raw) !== 0) {
    if (visited.has(current)) return undefined;
    visited.add(current);
    const issuer = certificates.find(
      (candidate) => !visited.has(candidate) && current.checkIssued(candidate) && current.verify(candidate.publicKey),
    );
    if (!issuer?.ca || !validAtCurrentTime(issuer)) return undefined;
    current = issuer;
  }
  return root.toString();
}

// Node caches and freezes these two stores for the lifetime of this isolate.
// Share their immutable union, including across per-frame authority adapters.
let roots: readonly string[] | undefined;

/** Node's "default" bundle includes NODE_EXTRA_CA_CERTS; keep edge login on bundled and OS roots only. */
export function systemCaCertificates(): readonly string[] {
  return (roots ??= Object.freeze([...new Set([...getCACertificates("bundled"), ...getCACertificates("system")])]));
}

/** RFC 6066 forbids IP literals in TLS SNI; tunnelled IP targets verify X.509 iPAddress SANs directly. */
export function tlsPeerIdentityOptions(servername?: string): {
  readonly servername?: string;
  readonly checkServerIdentity?: typeof checkServerIdentity;
} {
  if (!servername) return {};
  const target = servername.replace(/^\[|\]$/gu, "");
  return isIP(target) === 0
    ? { servername: target }
    : { checkServerIdentity: (_host, cert) => checkServerIdentity(target, cert) };
}

/**
 * One authority's transport. The fetcher is resolved from `globalThis.fetch` on every request so a
 * host that installs an interceptor after the daemon opened still observes authorization traffic;
 * the CA and SNI stay pinned to the authority the capability was serialized with.
 */
export function authorizationFetch(config: {
  readonly certificate?: string;
  readonly servername?: string;
}): typeof fetch {
  const ca = config.certificate ?? systemCaCertificates();
  return (input, init) => fetchWithTlsCa(globalThis.fetch, ca, input, init, config.servername);
}

class UnsupportedHttpProtocolError extends TypeError {
  readonly code = "unsupported_http_protocol";
}

export async function fetchWithTlsCa(
  fetcher: typeof fetch,
  ca: string | readonly string[],
  input: string | URL | Request,
  init?: RequestInit,
  servername?: string,
): Promise<Response> {
  const protocol = URL.parse(input instanceof Request ? input.url : input)?.protocol;
  if (protocol === "http:") return fetcher(input, init);
  if (protocol !== "https:") throw new UnsupportedHttpProtocolError("Expected an HTTP(S) request URL.");
  const dispatcher = new Agent({
    connect: {
      ca: typeof ca === "string" ? ca : [...ca],
      ...tlsPeerIdentityOptions(servername),
    },
  });
  try {
    const response = await fetcher(input, { ...init, dispatcher } as RequestInit & { dispatcher: Agent }),
      body = await response.arrayBuffer();
    return new Response([204, 205, 304].includes(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    await dispatcher.close();
  }
}

export async function probeSystemCaTrust(fetcher: typeof fetch, ca: readonly string[], url: string): Promise<boolean> {
  const endpoint = new URL(url);
  if (endpoint.protocol === "http:") {
    const response = await fetcher(url, { method: "HEAD", redirect: "manual" });
    await response.body?.cancel();
    return true;
  }
  if (endpoint.protocol !== "https:") throw new TypeError("Expected an HTTP(S) login listener URL.");

  const hostname = endpoint.hostname.replace(/^\[|\]$/gu, ""),
    port = endpoint.port === "" ? 443 : Number(endpoint.port);
  return new Promise<boolean>((resolve, reject) => {
    // Only this metadata probe reads authorization state; OIDC requests still reject untrusted peers.
    const socket = tlsConnect({
      host: hostname,
      port,
      ca: [...ca],
      rejectUnauthorized: false,
      ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
    });
    const onError = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("error", onError);
    socket.once("secureConnect", () => {
      const trusted = socket.authorized && !socket.authorizationError;
      socket.removeListener("error", onError);
      socket.destroy();
      resolve(trusted);
    });
  });
}
