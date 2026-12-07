import path from "node:path";
import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { accepted, nonEmpty, readFlags, rejected } from "./thin-command-flags.ts";
import type { ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";

export function parseEdgeJoin(
  args: readonly string[],
  rootDir: SafePath,
  json: boolean,
  inputs: ThinCliInputDirectory,
  method: string,
): ThinParseResult {
  const link = args[2];
  if (!nonEmpty(link) || link.startsWith("--"))
    return rejected("missing_field", "Use ha edge join <invite-link>.", json);
  const flags = readFlags("edge-join", args.slice(3), inputs);
  if (!flags.ok) return rejected(flags.code, flags.nextAction, json);
  const origins = flags.many.get("--origin"),
    originUrls = edgeJoinOrigins(origins);
  if (origins && !originUrls)
    return rejected(
      "invalid_field",
      "Supply one --origin <repoId=url> per invited repository (or <url> for a single repository).",
      json,
    );
  return accepted(
    rootDir,
    undefined,
    json,
    {
      kind: "rbac-bootstrap",
      operation: "edge-join",
      link,
      ...(originUrls ? { originUrls } : {}),
      ...(flags.one.get("--root") ? { workspaceRoot: path.resolve(flags.one.get("--root")!) } : {}),
      ...(flags.one.get("--quota-bytes") ? { quotaBytes: Number(flags.one.get("--quota-bytes")) } : {}),
    },
    method,
  );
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
