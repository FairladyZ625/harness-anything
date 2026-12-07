import { rejected } from "./thin-command-flags.ts";
import type { ThinParseResult } from "./thin-command-types.ts";

export function edgeJoinBootstrapRejection(
  f: { readonly one: ReadonlyMap<string, string>; readonly many: ReadonlyMap<string, string[]> },
  json: boolean,
): ThinParseResult | undefined {
  const operation = f.one.get("--operation");
  if (operation === "edge-join-create") {
    // The daemon decides whether username, email, and display name are needed: only a person
    // who is not a member yet creates an account, and the daemon alone knows the difference.
    if (
      !f.many.get("--join-repo")?.length ||
      (f.one.get("--join-mode") !== "member-device" &&
        (!f.one.get("--person-id") || !f.many.get("--join-group")?.length))
    )
      return rejected(
        "missing_field",
        "Edge invitations require --person-id and at least one --join-repo and --join-group.",
        json,
      );
  }
  if (["edge-join-status", "edge-join-revoke"].includes(operation ?? "") && !f.one.get("--join-id"))
    return rejected("missing_field", "Edge join status and revoke require --join-id.", json);
  return undefined;
}

export function edgeJoinOrigins(values: readonly string[] | undefined): Record<string, string> | undefined {
  if (!values) return undefined;
  const origins: Record<string, string> = {};
  for (const value of values) {
    const qualified = /^([a-z][a-z0-9-]{0,62})=(.*)$/su.exec(value),
      repoId = qualified?.[1] ?? "*",
      url = (qualified?.[2] ?? value).trim();
    if (!url || Object.hasOwn(origins, repoId)) return undefined;
    origins[repoId] = url;
  }
  return origins;
}

export function edgeJoinFields(flags: {
  readonly one: ReadonlyMap<string, string>;
  readonly many: ReadonlyMap<string, string[]>;
}): Record<string, unknown> {
  return {
    ...(flags.one.get("--join-mode") ? { joinMode: flags.one.get("--join-mode") } : {}),
    ...(flags.one.get("--join-id") ? { joinId: flags.one.get("--join-id") } : {}),
    ...(flags.many.get("--join-repo") ? { repoIds: flags.many.get("--join-repo") } : {}),
    ...(flags.many.get("--join-group") ? { groupIds: flags.many.get("--join-group") } : {}),
    ...(flags.one.get("--node-label") ? { nodeLabel: flags.one.get("--node-label") } : {}),
    ...(flags.one.get("--transport") ? { transport: flags.one.get("--transport") } : {}),
    ...(flags.one.get("--ssh-target") ? { sshTarget: flags.one.get("--ssh-target") } : {}),
  };
}
