export const thinCliLocalErrorCodes = Object.freeze([
  "oidc_device_expired",
  "command_not_found",
  "daemon_start_runtime_forbidden",
  "daemon_stopped_by_operator",
  "daemon_disconnect",
  "daemon_gone",
  "daemon_restarting",
  "daemon_target_conflict",
  // The registry is local state: an unreadable file must not read as an unreachable daemon.
  "daemon_registry_unreadable",
  "service_rejected",
  "duplicate_field",
  "invalid_field",
  "invalid_runtime_fast",
  "invalid_runtime_web_search",
  "missing_field",
  // The CLI reads a caller's outside-repository --source itself; a missing, unreadable or binary
  // file is refused before the daemon sees the command.
  "artifact_source_missing",
  "artifact_source_invalid",
  "materialization_failed",
  "unknown_field",
  "unsupported_command",
  "cli_render_failed",
  // `ha agent rollback` reads a retained declaration body before it writes, so this receipt can
  // be answered without the daemon (a corrupt version payload names the same code).
  "agent_version_unavailable",
  // `ha kb import` invokes pluggable external `kb-ingest-adapter/v1` adapters on caller-local files.
  "kb_adapter_unavailable",
  "kb_ingest_failed",
  "kb_excel_full_table_forbidden",
]);

export { cliCapabilities } from "./thin-command-help.ts";
export { runtimeBatchDeclarationFields } from "./thin-command-help.ts";
export { runtimeRunEfforts } from "./thin-command-help.ts";
export { renderThinCapabilities } from "./thin-command-help.ts";
export { firstCliCommandIndex } from "./thin-command-help.ts";
export { firstCliCommand } from "./thin-command-help.ts";
export { helpDomain } from "./thin-command-help.ts";
export { helpCommandPrefix } from "./thin-command-help.ts";
export { deriveThinCliInputs } from "./thin-command-inputs.ts";
export { cliCommandDomains } from "./thin-command-help.ts";
export { declaredCommandDomains } from "./thin-command-help.ts";
export { unsupportedCommandHint } from "./thin-command-help.ts";
export type { ThinHelpCatalogEntry } from "./thin-command-help.ts";
export type { ThinHelpWorkEntry } from "./thin-command-help.ts";
export type { ThinCommand } from "./thin-command-types.ts";
export type { ThinParseResult } from "./thin-command-types.ts";
export type { ThinCliInput } from "./thin-command-types.ts";

import path from "node:path";
import {
  daemonProtocolCommands,
  resolveThinCliCommand,
  safePath,
  thinCliCommands,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { accepted, globalOption, nonEmpty, rejected, stripGlobals } from "./thin-command-flags.ts";
import {
  clientLocalCommands,
  commandDomains,
  firstCliCommandIndex,
  unsupportedCommandHint,
} from "./thin-command-help.ts";
import type { ThinHelpCatalogEntry, ThinHelpWorkEntry } from "./thin-command-help.ts";
import { deriveInputDirectory } from "./thin-command-inputs.ts";
import { parseRouted, parseStorageRoute } from "./thin-command-router.ts";
import { parseResumeDispatch } from "./thin-command-runtime.ts";
import { parseTask } from "./thin-command-task.ts";
import { tasksOnlyInput } from "./task-list-presentation.ts";
import { preferTaskActionHelp } from "./task-action-help.ts";
import type { ProtocolCommand, ThinCliInputDirectory, ThinCommand, ThinParseResult } from "./thin-command-types.ts";

type LifecyclePublicationAction =
  | "task-create"
  | "task-start"
  | "task-submit"
  | "task-review-execution"
  | "task-respond-review"
  | "task-rework"
  | "task-complete"
  | "task-transfer-owner";

export function parseThinCommand(
  argv: readonly string[],
  cwd = process.cwd(),
  commands: readonly ProtocolCommand[] = daemonProtocolCommands,
): ThinParseResult {
  const rootDir = safePath(globalOption(argv, "--root") ?? cwd),
    repoId = globalOption(argv, "--repo"),
    json = argv.includes("--json"),
    args = stripGlobals(argv),
    route =
      commands === daemonProtocolCommands
        ? resolveThinCliCommand(args)
        : commands.find((entry) => entry.path.every((token, index) => args[index] === token)),
    inputs = deriveInputDirectory(route);
  // `--root` is a global daemon target for every command, and also the edge join workspace
  // selector. Reintroduce it for the route-local parser after global stripping.
  if (route?.id === "edge-join" && argv.includes("--root")) {
    const commandIndex = firstCliCommandIndex(argv),
      commandArgs = commandIndex < 0 ? [] : argv.slice(commandIndex + route.path.length),
      workspaceRoot = globalOption(commandArgs, "--root") ?? globalOption(argv, "--root");
    args.push("--root", workspaceRoot ?? "");
  }
  // Every accepted result names its route id, so the daemon-side logs can key the invocation by
  // the CLI command the user actually typed instead of the transport method it rode on.
  const declared = (result: ThinParseResult): ThinParseResult =>
    result.ok && route ? { ...result, command: { ...result.command, id: route.id } } : result;
  if (route?.id === "runtime-run" && args[2]?.startsWith("--") && args.includes("--resume-dispatch"))
    return declared(parseResumeDispatch(rootDir, repoId, json, args, inputs));
  if (route?.id === "task-dispatches" && nonEmpty(args[2]) && args.length === 3)
    return declared(
      accepted(rootDir, repoId, json, { kind: "task-dispatches", taskId: args[2] }, "repo.task.dispatches"),
    );
  const routed =
    parseStorageRoute(route, args, rootDir, repoId, json, inputs) ??
    parseRouted(route, args, rootDir, repoId, json, inputs);
  if (routed) return declared(resolveCallerPaths(routed, rootDir, cwd));
  if (!route || args[0] !== "task") return rejected("unsupported_command", unsupportedCommandHint(args), json);
  return declared(resolveCallerPaths(parseTaskRoute(route.id, args, rootDir, repoId, json, inputs), rootDir, cwd));
}

// A value naming a file belongs to the workspace the caller selected with --root (default cwd), and
// the daemon resolves file paths from the center's own root instead — a different directory when a
// worker runs inside a task worktree, whose own file then read as missing and whose real refusal
// (too large) was replaced by that wrong one. Resolving against the selected workspace root keeps
// one definition here and agrees with how every other workspace path flag reads; the local, fleet,
// and remote routes then all name the same file. Keyed by action kind because `source` is a
// free-text provenance label on fact-record, not a path. `packageSource` stays anchored to the cwd:
// its declaration makes it independent of the repository selection.
const workspacePathFields: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "task-artifact-add": ["source"],
});

function resolveCallerPaths(result: ThinParseResult, workspaceRoot: SafePath, cwd: string): ThinParseResult {
  if (!result.ok) return result;
  const action = result.command.action,
    resolved: Record<string, unknown> = { ...action };
  let changed = false;
  const resolve = (field: string, base: string): void => {
    const value = action[field];
    if (typeof value !== "string") return;
    resolved[field] = path.resolve(base, value);
    changed = true;
  };
  for (const field of workspacePathFields[action.kind] ?? []) resolve(field, workspaceRoot);
  resolve("packageSource", cwd);
  if (action.kind === "kb-publish" && typeof action.sourceRef === "string") {
    if (!/^doc_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(action.sourceRef)) {
      resolved.sourceRef = path.resolve(cwd, action.sourceRef);
      changed = true;
    }
  }
  if (action.kind === "task-push" && typeof action.bodyFile === "string") {
    const absolute = path.resolve(workspaceRoot, action.bodyFile),
      relative = path.relative(workspaceRoot, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      return rejected("invalid_field", "--body-file must stay within the selected repository.", result.command.json);
    resolved.bodyFile = absolute;
    changed = true;
  }
  return changed ? { ...result, command: { ...result.command, action: resolved as ThinCommand["action"] } } : result;
}

function parseTaskRoute(
  id: ProtocolCommand["id"] | LifecyclePublicationAction,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  return parseTask(id, args, rootDir, repoId, json, inputs);
}

export function renderThinHelp(
  catalog: readonly ThinHelpCatalogEntry[] = [],
  domain?: string,
  commandPrefix?: string,
  works: readonly ThinHelpWorkEntry[] = [],
  all = false,
): string {
  const rows = [
      ...thinCliCommands.map(({ id, usage, summary, help, path, helpTier }) => {
        const preferred = preferTaskActionHelp({ usage, summary, help });
        const detailed = usage.startsWith("ha task create ")
          ? {
              ...preferred,
              help: [
                preferred.help,
                "Risk tier selects the task flow: low is for a small localized change or docs-only work and skips review and consent; " +
                  "medium is the default for ordinary feature work and gets one functional review; high is for data, security, " +
                  "or protected-surface changes and gets full review plus consent.",
                'Examples: ha task create --title "Fix a typo" --risk-tier low; ha task create --title "Add a feature"; ' +
                  'ha task create --title "Change stored data format" --risk-tier high.',
                "Low uses a short package when the preset provides one. Submit checks the actual delivery diff with " +
                  "repository-configured risk-floor scripts; they may only raise the tier.",
              ]
                .filter(Boolean)
                .join("\n"),
            }
          : id === "task-list"
            ? {
                ...preferred,
                usage: `${preferred.usage} [${tasksOnlyInput.name}]`,
                help: `${preferred.help}\n    ${tasksOnlyInput.name} — ${tasksOnlyInput.description}`,
              }
            : preferred;
        // The tier is read off the command declaration; help and capabilities share that one list.
        return { ...detailed, route: path.join(" "), tier: helpTier };
      }),
      ...clientLocalCommands.map((command) => ({ ...command, route: command.path.join(" "), tier: "common" as const })),
    ],
    commandWords = commandPrefix?.split(" ") ?? [],
    matchedPrefix = commandWords
      .map((_, dropped) => commandWords.slice(0, commandWords.length - dropped).join(" "))
      .find(
        (prefix) =>
          prefix.split(" ").length > 2 && rows.some(({ usage }) => usage === prefix || usage.startsWith(`${prefix} `)),
      ),
    visible = matchedPrefix
      ? rows.filter(({ usage }) => usage === matchedPrefix || usage.startsWith(`${matchedPrefix} `))
      : domain
        ? rows.filter(({ usage }) => usage.split(" ")[1] === domain)
        : rows,
    // A named command and `--all` always get the detailed page: tiering narrows the domain
    // directory, never the reference for a command the reader asked for by name.
    layered =
      domain !== undefined && matchedPrefix === undefined && !all && visible.some(({ tier }) => tier !== "common"),
    byRoute = (left: { readonly route: string }, right: { readonly route: string }) =>
      left.route < right.route ? -1 : left.route > right.route ? 1 : 0,
    compactRow = ({ usage, summary }: { readonly usage: string; readonly summary: string }) =>
      `  ${usage}\n    ${summary}`,
    detailedRow = ({
      usage,
      summary,
      help,
    }: {
      readonly usage: string;
      readonly summary: string;
      readonly help?: string;
    }) => `  ${usage}\n    ${summary}${help ? `\n${help}` : ""}`,
    groups = commandDomains,
    body = domain
      ? layered
        ? [
            `Commands for ${domain} (common):`,
            ...visible
              .filter(({ tier }) => tier === "common")
              .sort(byRoute)
              .map(compactRow),
            ...["advanced", "maintenance"].flatMap((tier) => {
              const tierRows = visible.filter((row) => row.tier === tier).sort(byRoute);
              return tierRows.length
                ? [
                    "",
                    `${tier[0]!.toUpperCase()}${tier.slice(1)} (${tierRows.length}) — ha ${domain} --help --all lists their options:`,
                    ...tierRows.map(({ route }) => `  ha ${route}`),
                  ]
                : [];
            }),
            "",
            "Each command answers ha <command> --help with its full option reference.",
          ]
        : [
            matchedPrefix && !matchedPrefix.split(" ").at(-1)?.startsWith("-")
              ? `Command ${matchedPrefix}:`
              : `Commands for ${domain}:`,
            ...visible.map(detailedRow),
          ]
      : [
          "Commands:",
          ...groups.map(({ name, count }) => `  ${name} (${count} command${count === 1 ? "" : "s"})`),
          "",
          "Meta:",
          "  capabilities [--json] — Describe the contracted CLI command surface.",
          "  --version — Print the CLI package version.",
          "",
          "Organize work — a work is one root task plus its subtree: ha work create --title <name> --decision <id>, then " +
            "ha task create --work <id> --title <title>; ha work list · ha work show <id> · ha agenda --work <id>.",
          "",
          "Use ha <domain> --help for the commands in a domain.",
          ...rows.filter(({ usage }) => usage.includes("--service")).map(({ usage }) => `  ${usage}`),
        ],
    presetRows = catalog.length ? ["", "Recommended presets:", ...catalog.map(renderPresetHelpEntry)] : [],
    workRows = works.length
      ? [
          "",
          `Active works (${works.length} shown, newest activity first — the same rows ha work list returns):`,
          ...works.map(({ taskId, title }) => `  ${taskId} — ${title}`),
          // The rule the receipt candidates enforce: placement follows the work's goal, so a task
          // never lands under whichever line happens to be busy.
          "File this task with --work <id>, chosen by the work's goal: the task belongs where it serves that",
          "goal, not under whichever line is currently busy (ha work show <id> states the goal). No fitting",
          "work? ha work create --title <name> --decision <id> starts one, or file under a general work (defect fixes,",
          "system-friction governance).",
        ]
      : [];
  return ["Harness Anything thin CLI", "", ...body, ...workRows, ...presetRows].join("\n");
}

function renderPresetHelpEntry(entry: ThinHelpCatalogEntry): string {
  const contract = entry as ThinHelpCatalogEntry & {
    readonly defaultProfile?: string;
    readonly profiles?: readonly { readonly id: string }[];
    readonly outputShape?: string;
    readonly completionGates?: readonly string[];
  };
  const others = (contract.profiles ?? [])
    .map(({ id }) => id)
    .filter((id) => id !== contract.defaultProfile && id !== "lightweight");
  const description =
    entry.validity === "valid"
      ? [
          entry.description,
          `profile=${String(contract.defaultProfile)}${
            others.length ? ` (also ${others.map((id) => `--profile ${id}`).join(", ")})` : ""
          }`,
          `outputShape=${String(contract.outputShape)}`,
          `completionGates=${JSON.stringify(contract.completionGates)}`,
        ].join(" — ")
      : `${entry.validity}${entry.errorCode ? ` (${entry.errorCode})` : ""}`;
  return `  ${entry.id} — ${entry.title} — ${description}`;
}
