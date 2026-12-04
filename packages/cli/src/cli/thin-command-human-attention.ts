import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { accepted, readFlags, rejected } from "./thin-command-flags.ts";
import type { ProtocolCommand, ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";

export function parseHumanAttention(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const flags = readFlags(route.id, args.slice(route.path.length), inputs);
  if (!flags.ok) return rejected(flags.code, flags.nextAction, json);
  const windowDays = flags.many.get("--window-days");
  return accepted(
    rootDir,
    repoId,
    json,
    {
      kind: route.id,
      ...(flags.one.has("--person") ? { personId: flags.one.get("--person") } : {}),
      ...(windowDays ? { windowDays: windowDays.map(Number) } : {}),
    },
    route.method,
  );
}
