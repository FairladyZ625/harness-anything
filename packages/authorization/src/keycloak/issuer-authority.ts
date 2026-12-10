import type { OidcLoginAuthority } from "@harness-anything/kernel";

export function issuerForAuthority(authority: OidcLoginAuthority): string {
  if (authority.url.startsWith("builtin:")) return authority.url;
  return `${authority.url.replace(/\/$/u, "")}/realms/${encodeURIComponent(authority.realm)}`;
}

export function authoritySessionFor<
  T extends {
    readonly authority: {
      readonly url: string;
      readonly issuer?: string;
      readonly realm?: string;
      readonly clientId?: string;
      readonly certificate?: string;
      readonly servername?: string;
    };
  },
>(input: T) {
  const { authority: _authority, ...session } = input,
    authority = centerCredentialFor(input.authority);
  return {
    ...session,
    url: authority.url,
    realm: authority.realm,
    clientId: authority.clientId,
    ...(input.authority.issuer ? { issuer: input.authority.issuer } : {}),
    ...(input.authority.certificate ? { certificate: input.authority.certificate } : {}),
    ...(input.authority.servername ? { servername: input.authority.servername } : {}),
  };
}

export function centerSessionFor<
  T extends { readonly url: string; readonly realm?: string; readonly clientId?: string },
>(input: T): Omit<T, "url"> & OidcLoginAuthority {
  return centerCredentialFor(input);
}

export function interactiveAuthorityFor<
  T extends { readonly url: string; readonly issuer?: string; readonly realm?: string; readonly clientId?: string },
>(input: T) {
  if (input.realm) return { ...input, realm: input.realm, clientId: input.clientId ?? "harness-gui" };
  const authority = authorityForIssuer(input.issuer ?? input.url, "harness-gui");
  return { ...input, realm: authority.realm, clientId: input.clientId ?? authority.clientId };
}

export function centerCredentialFor<
  T extends { readonly url: string; readonly realm?: string; readonly clientId?: string },
>(input: T): Omit<T, "url"> & OidcLoginAuthority {
  const authority = input.realm
    ? ({ url: input.url, realm: input.realm, clientId: input.clientId ?? "harness-center" } as OidcLoginAuthority)
    : authorityForIssuer(input.url);
  return { ...input, ...authority };
}

export function authorityForIssuer(issuer: string, client = "harness-center"): OidcLoginAuthority {
  const url = new URL(issuer);
  if (url.protocol === "builtin:") return { url: issuer, realm: "local", clientId: client };
  const match = /\/realms\/([^/]+)\/?$/u.exec(url.pathname);
  if (!match) throw new TypeError("Identity authority URL must identify an issuer.");
  const realm = decodeURIComponent(match[1]);
  url.pathname = url.pathname.slice(0, match.index) || "/";
  url.search = "";
  url.hash = "";
  return { url: url.toString().replace(/\/$/u, ""), realm, clientId: client };
}
