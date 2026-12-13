import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import type { ThinHelpWorkEntry } from "./cli/thin-command-help.ts";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveCliVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, "utf8")) as {
        readonly name?: unknown;
        readonly version?: unknown;
      };
      if (pkg.name === "@harness-anything/cli" && typeof pkg.version === "string") return pkg.version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("CLI version could not be derived from package.json.");
}

export async function emitMeta(command: "version" | "capabilities", json: boolean): Promise<number> {
  if (command === "capabilities") {
    const { cliCapabilities, renderThinCapabilities } = await import("./cli/thin-command-help.ts");
    console.log(json ? JSON.stringify(cliCapabilities) : renderThinCapabilities());
    return 0;
  }
  const version = resolveCliVersion();
  console.log(json ? JSON.stringify({ ok: true, command, version }) : version);
  return 0;
}

export async function taskCreateHelpCatalog(argv: readonly string[]): Promise<
  Array<{
    id: string;
    title: string;
    description: string;
    validity: string;
    errorCode?: string;
  }>
> {
  void argv;
  return [];
}

/** Help remains local; it does not open a daemon connection to enrich the static command contract. */
export async function taskCreateHelpWorks(argv: readonly string[]): Promise<readonly ThinHelpWorkEntry[]> {
  void argv;
  return [];
}

export function cliFailure(command: string, code: string, expectation: string): JsonObject {
  return {
    schema: "command-receipt/v2",
    ok: false,
    command,
    outcome: "op_rejected",
    opId: "N/A",
    origin: "cli",
    code,
    evidence: `rejection:${code}`,
    error: { code },
    diagnostic: {
      kind: "validation",
      entity: "cli-command",
      field: "input",
      actual: code,
      expectation,
    },
  };
}
