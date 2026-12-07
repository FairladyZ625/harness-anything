import type { OidcLoginAuthority } from "@harness-anything/kernel";

export function issuerForAuthority(authority: OidcLoginAuthority): string {
  return `${authority.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(authority.realm)}`;
}

export function authoritySessionFor<
  T extends {
    readonly authority: { readonly url: string; readonly certificate?: string; readonly servername?: string };
  },
>(input: T) {
  const { authority: _authority, ...session } = input,
    authority = authorityForIssuer(input.authority.url);
  return {
    ...session,
    url: authority.url,
    realm: authority.realm,
    clientId: authority.clientId,
    ...(input.authority.certificate ? { certificate: input.authority.certificate } : {}),
    ...(input.authority.servername ? { servername: input.authority.servername } : {}),
  };
}

export function centerSessionFor<T extends { readonly url: string }>(input: T): Omit<T, "url"> & OidcLoginAuthority {
  return { ...input, ...authorityForIssuer(input.url) };
}

export function interactiveAuthorityFor<T extends { readonly url: string; readonly issuer?: string }>(input: T) {
  const authority = authorityForIssuer(input.issuer ?? input.url);
  return { ...input, realm: authority.realm, clientId: authority.clientId };
}

export function centerCredentialFor<T extends { readonly url: string; readonly realm?: string }>(
  input: T,
): Omit<T, "url"> & OidcLoginAuthority {
  const authority = input.realm ? (input as T & OidcLoginAuthority) : authorityForIssuer(input.url);
  return { ...input, ...authority };
}

export function authorityForIssuer(issuer: string, client = "harness-center"): OidcLoginAuthority {
  const url = new URL(issuer),
    match = /\/realms\/([^/]+)\/?$/u.exec(url.pathname);
  if (!match) throw new TypeError("Identity authority URL must identify an issuer.");
  const realm = decodeURIComponent(match[1]);
  url.pathname = url.pathname.slice(0, match.index) || "/";
  url.search = "";
  url.hash = "";
  return { url: url.toString().replace(/\/$/u, ""), realm, clientId: client };
}
