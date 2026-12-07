import {
  cliContractPolicy,
  cliOperationalPolicy as cliPolicy,
} from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { existsSync } from "node:fs";
import path from "node:path";
import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { edgeJoinFields, parseEdgeJoin } from "./thin-command-edge-join.ts";
import { parseDecision } from "./thin-command-decision.ts";
import { parseDoc } from "./thin-command-doc.ts";
import { parseFact } from "./thin-command-fact.ts";
import { channelRouteParsers, peerRouteParsers } from "./thin-command-peer.ts";
import { accepted, nonEmpty, optionalFlags, readFlags, rejected, rejectInput } from "./thin-command-flags.ts";
import { parsePreset } from "./thin-command-preset.ts";
import { jsonContainerFlag, parseProjected, projectFlags } from "./thin-command-projection.ts";
import { parseRuntimeInstance } from "./thin-command-runtime-instance.ts";
import { parseProvider } from "./thin-command-provider.ts";
import { agentRunRecovery, parseRuntime } from "./thin-command-runtime.ts";
import { parseSchedule } from "./thin-command-schedule.ts";
import { parseEntityAssignment, parseRoutedSpecial } from "./thin-command-router-special.ts";
import { parseVerticalKindRouted } from "./thin-command-vertical-kind.ts";
import { parseHumanAttention } from "./thin-command-human-attention.ts";
import type { ProtocolCommand, ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";
type RoutedParser = (
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
) => ThinParseResult;

type SuccessfulFlags = Extract<ReturnType<typeof readFlags>, { ok: true }>;
const parseProviderRoute: RoutedParser = (route, args, rootDir, _repoId, json, inputs) =>
  parseProvider(route, args, rootDir, json, inputs);

function validateEdgeJoinBootstrap(f: SuccessfulFlags, json: boolean): ThinParseResult | undefined {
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

const dedicatedRouteParsers = new Map<string, RoutedParser>([
  [
    "edge-join",
    (route, args, rootDir, _repoId, json, inputs) => parseEdgeJoin(args, rootDir, json, inputs, route.method),
  ],
  ["rbac-bootstrap", (_route, args, rootDir, _repoId, json, inputs) => parseRbacBootstrap(args, rootDir, json, inputs)],
  [
    "repo-bootstrap",
    (_route, args, rootDir, _repoId, json, inputs) => parseBootstrapRouted(args, rootDir, json, inputs),
  ],
  ["work-list", parseWorkRead],
  ["work-show", parseWorkRead],
  ["work-receipt", parseWorkRead],
  ["work-watch", parseWorkRead],
  ["human-attention", parseHumanAttention],
  ["agent-retire", parseAgentRetire],
  ["provider-create", parseProviderRoute],
  ["provider-delete", parseProviderRoute],
  ["provider-list", parseProviderRoute],
  ["provider-probe", parseProviderRoute],
  ["provider-show", parseProviderRoute],
  ["provider-update", parseProviderRoute],
  ...peerRouteParsers,
  ...channelRouteParsers,
]);

const RBAC_STRING_FLAGS = (
  "--operation --mode --authority --backup-dir --expected-version --operation-id " +
  "--listen-address --hostname --certificate-file --certificate-key-file --certificate-mode " +
  "--team-id --team-name --node-id --platform --person-id --group-id --resource --username --email --display-name --limits"
).split(" ");

function camelCaseFlag(flag: string): string {
  return flag.slice(2).replace(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase());
}

function parseRbacBootstrap(
  args: readonly string[],
  rootDir: SafePath,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const f = readFlags("rbac-bootstrap", args.slice(1), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  const operation = f.one.get("--operation"),
    mode = f.one.get("--mode");
  // Registering without a version read creates the node, and the center mints its credential then
  // and only then. Refusing here keeps a credential from being minted with nowhere to put it.
  if (operation === "node-register" && !f.one.get("--expected-version") && !f.one.get("--credential-file"))
    return rejected(
      "missing_field",
      "A first node registration writes the node's machine credential into --credential-file <path>, a new file only you can read; nothing was registered.",
      json,
    );
  if (mode === "external" && !f.booleans.has("--secret-stdin"))
    return rejected("missing_field", "External configuration requires --secret-stdin.", json);
  if (f.booleans.has("--secret-stdin") && mode !== "external")
    return rejected("invalid_field", "--secret-stdin requires --mode external.", json);
  if (operation === "session-lifetime-set" && !f.one.get("--expected-version"))
    return rejected(
      "missing_field",
      "session-lifetime-set needs --expected-version. Run ha bootstrap --operation session-lifetime first and pass its version.",
      json,
    );
  let parsedDeviceScope: unknown;
  if (operation === "device-limits-set") {
    const rawDeviceScope = f.one.get("--limits");
    if (!f.one.get("--expected-version") || !f.one.get("--node-id") || !rawDeviceScope)
      return rejected(
        "missing_field",
        "device-limits-set requires --node-id, --expected-version from device-list, and --limits <json>. Read current limits with ha bootstrap --operation device-list.",
        json,
      );
    parsedDeviceScope = jsonContainerFlag(rawDeviceScope, false);
    if (typeof parsedDeviceScope === "string")
      return rejected("invalid_field", "--limits must be a JSON object.", json);
  }
  const administratorFields = ["--username", "--email", "--display-name", "--person-id", "--password-file"];
  if (operation === "bootstrap-admin" && administratorFields.some((flag) => !f.one.get(flag)))
    return rejected("missing_field", `First administrator creation requires ${administratorFields.join(", ")}.`, json);
  const edgeJoinError = validateEdgeJoinBootstrap(f, json);
  if (edgeJoinError) return edgeJoinError;
  if (
    operation !== "bootstrap-admin" &&
    operation !== "edge-join-create" &&
    ["--username", "--email", "--display-name", "--password-file"].some((flag) => f.one.has(flag))
  )
    return rejected("invalid_field", "Administrator fields require --operation bootstrap-admin.", json);
  return accepted(
    rootDir,
    undefined,
    json,
    {
      kind: "rbac-bootstrap",
      ...(["login", "session", "logout", "health"].includes(operation ?? "") ||
      mode === "external" ||
      (mode === "managed" && operation !== "listener" && operation !== "listener-set") ||
      f.one.get("--join-mode") === "member-device"
        ? { rootDir }
        : {}),
      ...Object.fromEntries(
        RBAC_STRING_FLAGS.flatMap((flag) => {
          const value = f.one.get(flag);
          return value ? [[camelCaseFlag(flag), value]] : [];
        }),
      ),
      ...(f.booleans.has("--confirm") ? { confirm: true } : {}),
      ...(f.booleans.has("--force") ? { force: true } : {}),
      ...(f.booleans.has("--secret-stdin") ? { secretStdin: true } : {}),
      ...(f.one.get("--seconds") ? { sessionLifetimeSeconds: Number(f.one.get("--seconds")) } : {}),
      ...(f.one.get("--port") ? { port: Number(f.one.get("--port")) } : {}),
      ...(f.one.get("--password-file") ? { passwordFile: path.resolve(f.one.get("--password-file")!) } : {}),
      ...(parsedDeviceScope === undefined ? {} : { limits: parsedDeviceScope }),
      // The daemon writes the file, so it is told where the caller's relative path points.
      ...(f.one.get("--credential-file") ? { credentialFile: path.resolve(f.one.get("--credential-file")!) } : {}),
      ...edgeJoinFields(f),
    },
    "daemon.rbac.manage",
  );
}

export function parseRouted(
  route: ProtocolCommand | undefined,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult | undefined {
  if (!route) return undefined;
  if (route.id === "permission-request-decide")
    return rejected("unsupported_command", "Review the exact request version in the GUI.", json);
  const rootCommand = route.path[0];
  const dedicated = dedicatedRouteParsers.get(route.id);
  if (dedicated) return dedicated(route, args, rootDir, repoId, json, inputs);
  const special = parseRoutedSpecial(route, args, rootDir, repoId, json, inputs);
  if (special) return special;
  const entityPin = parseEntityPinRouted(route, args, rootDir, repoId, json);
  if (entityPin) return entityPin;
  if (route.id === "ledger-reconcile") return parseLedgerReconcileRouted(route, args, rootDir, repoId, json, inputs);
  if (route.id === "ledger-audit-export")
    return parseProjected(route.id, args.slice(2), rootDir, repoId, json, inputs, {}, {}, route.method);
  if (rootCommand === "runtime" && route.path[1] === "instance")
    return parseRuntimeInstance(route, args, rootDir, repoId, json, inputs);
  if (rootCommand === "runtime") return parseRuntime(route, args, rootDir, repoId, json, inputs);
  if (route.id === "agent-run") return parseAgentRun(route, args, rootDir, repoId, json, inputs);
  if (
    ["agent", "squad", "schedule", "task"].includes(rootCommand) &&
    (route.id.endsWith("-assign") || route.id.endsWith("-unassign"))
  )
    return parseEntityAssignment(route, args, rootDir, repoId, json, inputs);
  if (rootCommand === "schedule") return parseSchedule(route, args, rootDir, repoId, json, inputs);
  if (["access", "settings", "ci", "dossier", "ceo"].includes(rootCommand))
    return parseProjected(
      route.id,
      args.slice(route.path.length),
      rootDir,
      repoId,
      json,
      inputs,
      // An alias command (settings-show) declares the Action kind it shares a handler with; the
      // wire Action must name that kind, not the command id.
      "actionKind" in route ? { kind: route.actionKind } : {},
      route.id === "node-unregister" ? { operation: "node-unregister" } : {},
      route.method,
    );
  if (rootCommand === "event")
    return parseEventRouted(route, args, rootDir, repoId, json || route.id === "event-subscribe", inputs);
  if (rootCommand === "repo") return parseRepoLifecycle(route, args, rootDir, repoId, json, inputs);
  if (rootCommand === "people") return parsePeople(route, args, rootDir, repoId, json, inputs);
  if (route.id === "receipt-show" && nonEmpty(args[2])) {
    const f = readFlags(route.id, args.slice(3), inputs);
    if (!f.ok) return rejected(f.code, f.nextAction, json);
    const wait = f.one.get("--wait"),
      timeout = f.one.get("--timeout-ms");
    if (timeout !== undefined && (!/^[0-9]+$/u.test(timeout) || Number(timeout) > cliPolicy.defaultValue.waitMaximumMs))
      return rejected("invalid_field", "--timeout-ms must be between 0 and 60000.", json);
    return accepted(
      rootDir,
      repoId,
      json,
      {
        kind: "receipt-show",
        opId: args[2],
        ...(wait ? { waitFor: wait.split(",") } : {}),
        ...(timeout === undefined ? {} : { timeoutMs: Number(timeout) }),
      },
      route.method,
    );
  }
  if (rootCommand === "doc") return parseDoc(route.id, args, rootDir, repoId, json, inputs);
  if (rootCommand === "todo") {
    const field = route.id === "todo-add" ? "text" : "todoId";
    const positional = route.id === "todo-list" ? {} : { [field]: args[2] };
    if (route.id !== "todo-list" && !nonEmpty(args[2])) return rejected("missing_field", `Use ${route.usage}.`, json);
    return parseProjected(
      route.id,
      args.slice(route.id === "todo-list" ? 2 : 3),
      rootDir,
      repoId,
      json,
      inputs,
      positional,
      {},
      route.method,
    );
  }
  if (rootCommand === "fact") return parseFact(route.id, args, rootDir, repoId, json, inputs);
  if (rootCommand === "decision") return parseDecision(route, args, rootDir, repoId, json, inputs);
  if (route.id === "distill-candidate" || route.id === "distill-promote")
    return parseProjected(
      route.id,
      args.slice(2),
      rootDir,
      repoId,
      json,
      inputs,
      {},
      route.id === "distill-promote" ? { confidence: "medium", memoryClass: "semantic" } : {},
    );
  if (rootCommand === "relation") return parseRelationRouted(route, args, rootDir, repoId, json, inputs);
  if (rootCommand === "entity") return parseEntityRouted(route, args, rootDir, repoId, json, inputs);
  if (rootCommand === "vertical") {
    // Only the kind authoring verbs are routed here; `ha vertical validate` shares the root and is a
    // preset command, so an unclaimed shape must fall through to the preset parser rather than be
    // returned as an unsupported command.
    const kind = parseVerticalKindRouted(route, args, rootDir, repoId, json, inputs);
    if (kind) return kind;
  }
  if (route.phase.startsWith("Preset-") || rootCommand === "agent" || rootCommand === "squad")
    return parsePreset(route, args, rootDir, repoId, json, inputs);
  return undefined;
}

function parseEntityPinRouted(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
): ThinParseResult | undefined {
  if (route.id !== "entity-pin" && route.id !== "entity-unpin") return undefined;
  const entityRef = args[1];
  return nonEmpty(entityRef) && args.length === 2
    ? accepted(rootDir, repoId, json, { kind: route.id, entityRef })
    : rejected("missing_field", `Use ha ${route.id === "entity-pin" ? "pin" : "unpin"} <entity-ref>.`, json);
}

export function parseStorageRoute(
  route: ProtocolCommand | undefined,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult | undefined {
  if (route?.id !== "ledger-backup" && route?.id !== "ledger-restore-drill") return undefined;
  const positionalIndex = route.id === "ledger-backup" ? 1 : 2,
    backupDir = args[positionalIndex];
  if (!nonEmpty(backupDir)) return rejected("missing_field", `${route.usage} requires a directory.`, json);
  const flags = readFlags(route.id, args.slice(positionalIndex + 1), inputs);
  if (!flags.ok) return rejected(flags.code, flags.nextAction, json);
  return accepted(
    rootDir,
    repoId,
    json,
    {
      kind: route.id,
      backupDir,
      ...(flags.one.get("--shadow-parent") ? { shadowParent: flags.one.get("--shadow-parent") } : {}),
    },
    route.method,
  );
}

function parseEventRouted(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  if (route.id === "event-show") {
    const opId = args[2];
    return nonEmpty(opId)
      ? parseProjected(route.id, args.slice(3), rootDir, repoId, json, inputs, { opId }, {}, route.method)
      : rejected("missing_field", "Use ha event show <op-id|event-id>.", json);
  }
  return parseProjected(route.id, args.slice(2), rootDir, repoId, json, inputs, {}, {}, route.method);
}

function parseRepoLifecycle(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const targetRepoId = args[2];
  if (!nonEmpty(targetRepoId)) return rejected("missing_field", `Use ha repo ${route.path[1]} <repo-id>.`, json);
  const projected = parseProjected(
    route.id,
    args.slice(3),
    rootDir,
    repoId,
    json,
    inputs,
    { repoId: targetRepoId },
    {},
    route.method,
  );
  if (!projected.ok || route.id !== "repo-purge") return projected;
  const action = projected.command.action,
    scope = action.scope,
    backup = action.backup,
    confirm = action.confirm;
  if (scope === "cache" && (backup !== undefined || confirm !== undefined))
    return rejected("invalid_field", "--backup and --confirm are only valid with --scope all.", json);
  if (scope !== "all") return projected;
  if (typeof backup !== "string" || !nonEmpty(backup))
    return rejected("missing_field", "Use --backup <absolute-directory> with --scope all.", json);
  if (!path.isAbsolute(backup)) return rejected("invalid_field", "--backup must be an absolute path.", json);
  if (existsSync(backup)) return rejected("invalid_field", "--backup destination must not already exist.", json);
  if (confirm !== targetRepoId)
    return rejected("invalid_field", `--confirm must exactly match repository id ${targetRepoId}.`, json);
  return projected;
}

function parseAgentRun(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const agentId = args[2],
    f = readFlags(route.id, args.slice(3), inputs);
  if (!nonEmpty(agentId)) return rejected("missing_field", "Use ha agent run <agent-id> --task <task-id>.", json);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  const resumeDispatch = f.one.get("--resume-dispatch");
  if (!f.one.get("--task") && !resumeDispatch && !f.booleans.has("--claim-next"))
    return rejected("missing_field", "Use --task <task-id>, --claim-next, or --resume-dispatch <dispatch-id>.", json);
  const cwd = f.one.get("--cwd"),
    noStream = f.booleans.has("--no-stream");
  return accepted(
    rootDir,
    repoId,
    json,
    {
      kind: "runtime-run",
      agentId,
      ...(f.booleans.has("--claim-next") ? { claimNext: cliContractPolicy.defaultValue.claimNext } : {}),
      ...(resumeDispatch ? { dispatchId: resumeDispatch } : {}),
      ...agentRunRecovery(f.one),
      ...(f.booleans.has("--enable-handoff") ? { handoffEnabled: true } : {}),
      ...(f.booleans.has("--thread") ? { thread: true } : {}),
      taskId: f.one.get("--task"),
      ...optionalFlags(f.one, [
        ["--to", "targetAgentId"],
        ["--instance", "runtimeInstanceId"],
        ["--prompt", "prompt"],
        ["--prompt-file", "promptFile"],
        ["--mission", "missionName"],
        ["--model", "model"],
        ["--effort", "effort"],
        ["--mcp-policy", "mcpPolicy"],
        ["--on-exit", "onExitCommand"],
        ["--expected-agent-digest", "expectedAgentDeclarationDigest"],
        ["--expected-skill-digest", "expectedSkillSnapshotDigest"],
      ]),
      ...(f.booleans.has("--fast") ? { fast: true } : {}),
      ...(f.booleans.has("--dry-run") ? { dryRun: true } : {}),
      // Without --cwd the daemon picks: the task's own worktree, or the resumed dispatch's cwd.
      ...(cwd ? { cwd: cwd !== "." ? { scope: "repo-relative", path: cwd } : { scope: "repo-root" } } : {}),
      ...(!noStream ? { detach: true } : {}),
      ...(noStream ? { noStream: true } : {}),
    },
    route.method,
  );
}

function parseAgentRetire(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const agentId = args[2],
    f = readFlags(route.id, args.slice(3), inputs);
  if (!nonEmpty(agentId)) return rejected("missing_field", "Use ha agent retire <agent-id> --reason <text>.", json);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  return accepted(
    rootDir,
    repoId,
    json,
    {
      kind: "agent-retire",
      agentId,
      reason: f.one.get("--reason"),
      ...(f.one.get("--successor") ? { successor: f.one.get("--successor") } : {}),
    },
    route.method,
  );
}

function parseBootstrapRouted(
  args: readonly string[],
  rootDir: SafePath,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const f = readFlags("repo-bootstrap", args.slice(1), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  return accepted(rootDir, undefined, json, {
    kind: "repo-bootstrap",
    ...(f.one.has("--repo-id") ? { repoId: f.one.get("--repo-id") } : {}),
    ...(f.one.has("--person-id") ? { personId: f.one.get("--person-id") } : {}),
    ...(f.one.has("--display-name") ? { displayName: f.one.get("--display-name") } : {}),
    ...(f.one.get("--name") ? { name: f.one.get("--name") } : {}),
    ...(f.one.get("--vertical") ? { vertical: f.one.get("--vertical") } : {}),
    ...(f.one.get("--preset") ? { preset: f.one.get("--preset") } : {}),
    ...(f.booleans.has("--add-npm-scripts") ? { addNpmScripts: true } : {}),
    ...(f.booleans.has("--configure-only") ? { configureOnly: true } : {}),
  });
}

function parseLedgerReconcileRouted(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const f = readFlags(route.id, args.slice(2), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  const generation = f.one.get("--generation");
  if (generation !== "1") return rejected("invalid_field", "--generation currently requires 1.", json);
  return accepted(rootDir, repoId, json, { kind: "ledger-reconcile", generation: 1 }, route.method);
}

const peopleRequiredInputs: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "people-delegate": ["--token-id", "--runtime-session-id", "--action", "--expires-at"],
  "people-revoke-delegation": ["--token-id"],
});

function parseEntityRouted(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  if (route.id === "entity-import") return parseEntityImportRouted(route, args, rootDir, repoId, json, inputs);
  if (route.id === "entity-update" || route.id === "entity-archive" || route.id === "entity-delete") {
    const entityKind = args[2],
      projected = parseProjected(route.id, args.slice(3), rootDir, repoId, json, inputs, {}, {}, route.method);
    if (!nonEmpty(entityKind))
      return rejected("missing_field", `Use ha entity ${route.id.slice("entity-".length)} <kind>.`, json);
    if (!projected.ok) return projected;
    return accepted(rootDir, repoId, json, { ...projected.command.action, entityKind });
  }
  const entityKind = args[2],
    f = readFlags(route.id, args.slice(3), inputs);
  if (!nonEmpty(entityKind))
    return rejected("missing_field", `Use ha entity ${route.id.slice("entity-".length)} <kind>.`, json);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  return accepted(rootDir, repoId, json, {
    kind: route.id,
    entityKind,
    ...(route.id === "entity-get" ? { entityId: f.one.get("--id") } : {}),
  });
}

function parseEntityImportRouted(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const projected = parseProjected(route.id, args.slice(2), rootDir, repoId, json, inputs, {}, {}, route.method);
  if (!projected.ok) return projected;
  const action = projected.command.action,
    hasEntityId = typeof action.entityId === "string",
    hasSourceIdentity = typeof action.sourceIdentity === "string";
  return hasEntityId === hasSourceIdentity
    ? projected
    : rejected(
        "invalid_field",
        "Use --entity-id and --source-identity together for an explicit relink, or omit both.",
        json,
      );
}

function parsePeople(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const projected = parseProjected(route.id, args.slice(2), rootDir, repoId, json, inputs, {}, {}, route.method);
  if (!projected.ok) return projected;
  const action = projected.command.action,
    fromFile = typeof action.fromFile === "string",
    jsonInput = typeof action.jsonInput === "string",
    directFields = Object.keys(action).filter(
      (field) => field !== "kind" && field !== "fromFile" && field !== "jsonInput",
    );
  if (fromFile && jsonInput)
    return rejected("invalid_field", "Use only one of --from-file <path> or --json-input <json|@->.", json);
  if (fromFile || jsonInput)
    return directFields.length === 0
      ? projected
      : rejected(
          "invalid_field",
          "Use one of --from-file <path> or --json-input <json|@-> by itself, or provide the complete direct flag set.",
          json,
        );
  for (const input of peopleRequiredInputs[route.id] ?? []) {
    const field = input.slice(2).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
    if (!Object.hasOwn(action, field)) return rejectInput(inputs, route.id, input, json);
  }
  return projected;
}

function parseRelationRouted(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult | undefined {
  if (route.id === "relation-list" || route.id === "relation-triples")
    return parseProjected(route.id, args.slice(2), rootDir, repoId, json, inputs);
  if (route.id === "relation-relate")
    return normalizeRelationRelateFailure(
      parseProjected(
        route.id,
        args.slice(2),
        rootDir,
        repoId,
        json,
        inputs,
        {},
        { direction: "directed", origin: "declared" },
        route.method,
      ),
      json,
    );
  if (route.id === "relation-unrelate") {
    const relationId = args[2];
    return typeof relationId === "string" && /^rel_[0-9a-f]{16}$/u.test(relationId)
      ? parseProjected(route.id, args.slice(3), rootDir, repoId, json, inputs, { relationId }, {}, route.method)
      : rejected(
          "invalid_field",
          "Use ha relation unrelate rel_<16-hex> --reason <text> --expected-version <n>.",
          json,
        );
  }
  if (route.id === "relation-reconfirm") {
    const relationId = args[2];
    return typeof relationId === "string" && /^rel_[0-9a-f]{16}$/u.test(relationId)
      ? parseProjected(route.id, args.slice(3), rootDir, repoId, json, inputs, { relationId }, {}, route.method)
      : rejected(
          "invalid_field",
          "Use ha relation reconfirm rel_<16-hex> --expected-version <n> --rationale <text>.",
          json,
        );
  }
  return undefined;
}

function normalizeRelationRelateFailure(result: ThinParseResult, json: boolean): ThinParseResult {
  if (result.ok || result.code !== "invalid_field") return result;
  if (result.nextAction.startsWith("--expected-version is required."))
    return rejected(
      "missing_field",
      "Add --expected-version 0 when creating a new Relation, then rerun the command.",
      json,
    );
  return result.nextAction.startsWith("--rationale is required.")
    ? rejected("missing_field", "Add --rationale <why>, then rerun the command.", json)
    : result;
}

function parseWorkRead(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const hasTaskId = route.id !== "work-list",
    taskId = hasTaskId ? args[2] : undefined;
  if (hasTaskId && !nonEmpty(taskId))
    return rejected("missing_field", `work root task id is required: ha work ${route.id.slice(5)} <work-id>.`, json);
  const f = readFlags(route.id, args.slice(hasTaskId ? 3 : 2), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  if (route.id === "work-watch") {
    for (const [flag, maximum] of [
      ["--timeout-ms", 86_400_000],
      ["--interval-ms", 25_000],
    ] as const) {
      const value = f.one.get(flag);
      if (
        value !== undefined &&
        (!/^(?:0|[1-9][0-9]*)$/u.test(value) ||
          !Number.isSafeInteger(Number(value)) ||
          Number(value) > maximum ||
          (flag === "--interval-ms" && Number(value) === 0))
      )
        return rejected(
          "invalid_field",
          `${flag} must be ${flag === "--interval-ms" ? "between 1 and 25000" : "a nonnegative safe integer up to 86400000"}.`,
          json,
        );
    }
  }
  const parsed = accepted(
    rootDir,
    repoId,
    json,
    {
      kind: route.id,
      ...(taskId === undefined ? {} : { taskId }),
      ...projectFlags(route.id, f),
      ...(f.booleans.has("--all") ? { all: true } : {}),
    },
    route.method,
  );
  if (!parsed.ok || route.id !== "work-watch") return parsed;
  const {
    once: _once,
    ndjson: _ndjson,
    timeoutMs: _timeoutMs,
    intervalMs: _intervalMs,
    ...action
  } = parsed.command.action;
  return {
    ok: true,
    command: {
      ...parsed.command,
      action: { ...action, kind: "work-watch", taskId },
      workWatch: {
        once: f.booleans.has("--once"),
        ...(f.one.has("--timeout-ms") ? { timeoutMs: Number(f.one.get("--timeout-ms")) } : {}),
        ...(f.one.has("--interval-ms") ? { intervalMs: Number(f.one.get("--interval-ms")) } : {}),
      },
    },
  };
}
