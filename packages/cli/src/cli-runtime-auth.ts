import { renderLifecyclePhase } from "./cli-render.ts";
import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { cliErrorMessage } from "./cli-error.ts";
import { cliFailure } from "./cli-meta.ts";
import type { ThinCommand } from "./cli/thin-command.ts";
import { relayRuntimeAuthTerminal, runCommandThroughDaemon } from "./daemon/client.ts";
import { randomUUID } from "node:crypto";

// Sign-in is interactive by design: the daemon spawns the provider CLI on the instance's isolated
// state root inside a daemon-owned PTY, and this bridge puts the operator's terminal in front of
// it. The person completes the provider's own prompts; the CLI never sees or handles credentials.
export async function runRuntimeAuthCommand(
  command: ThinCommand,
  writeActivity: (text: string) => void,
  ports: {
    readonly runCommandThroughDaemon?: typeof runCommandThroughDaemon;
    readonly relayRuntimeAuthTerminal?: typeof relayRuntimeAuthTerminal;
  } = {},
): Promise<JsonObject> {
  const runCommand = ports.runCommandThroughDaemon ?? runCommandThroughDaemon,
    relayTerminal = ports.relayRuntimeAuthTerminal ?? relayRuntimeAuthTerminal,
    spawned = await runCommand({
      ...command,
      action: {
        ...command.action,
        idempotencyKey:
          typeof command.action.idempotencyKey === "string"
            ? command.action.idempotencyKey
            : `runtime-auth-${randomUUID()}`,
      },
    });
  if (spawned.ok !== true || typeof spawned.sessionId !== "string") return spawned;
  let exitCode: number;
  try {
    exitCode = await relayTerminal(command, spawned.sessionId, writeActivity);
  } catch (error) {
    return runtimeRejected(
      command.action.kind,
      "daemon_disconnect",
      `The sign-in terminal stream failed: ${cliErrorMessage(error)}. ` +
        `The isolated state root keeps whatever the provider already stored; re-run the command to try again.`,
    );
  }
  const receipt: JsonObject = {
    ...spawned,
    command: command.action.kind,
    exitCode,
    summary: `${command.action.kind}: provider terminal exited ${exitCode}`,
  };
  if (exitCode !== 0 || command.action.kind !== "runtime-instance-login") return receipt;

  const instanceId = command.action.instanceId;
  if (typeof instanceId !== "string") return receipt;
  const showCommand: ThinCommand = {
    ...command,
    id: "runtime-instance-show",
    method: "daemon.runtimeInstance.show",
    action: { kind: "runtime-instance-show", instanceId },
  };
  try {
    const observed = await runCommand(showCommand),
      instance = observed.instance as Record<string, unknown> | undefined;
    if (observed.ok !== true || !instance)
      return {
        ...receipt,
        accountProbeError: "Could not inspect the runtime instance after sign-in.",
        summary: `${receipt.summary}\nCould not inspect the runtime instance after sign-in.`,
      };
    if (instance.credentialSource !== "instance" && instance.kindId !== "agy" && instance.kindId !== "agy-acp")
      return receipt;

    const accountProbe = await runCommand({
        ...showCommand,
        action: { ...showCommand.action, probe: true },
      }),
      probeSummary =
        typeof accountProbe.summary === "string"
          ? accountProbe.summary
          : accountProbe.ok === true
            ? "Account probe finished."
            : `Account probe failed (${String(accountProbe.code ?? "unknown")}).`;
    return {
      ...receipt,
      accountProbe,
      summary: `${receipt.summary}\n${probeSummary}`,
    };
  } catch (error) {
    const detail = cliErrorMessage(error);
    return {
      ...receipt,
      accountProbeError: detail,
      summary: `${receipt.summary}\nAccount probe could not complete: ${detail}`,
    };
  }
}

function renderSessionPermissionLines(session: Record<string, unknown>): readonly string[] {
  if (session.effectivePermissionMode === undefined) return [];
  const source = String(session.permissionModeSource ?? "unknown"),
    requested = String(session.requestedPermissionMode ?? "-");
  return [`permission: ${String(session.effectivePermissionMode)} (source: ${source}, requested: ${requested})`];
}

function sanitizeStatusCell(value: string): string {
  return value.replace(/[\t\r\n]+/gu, " ").trim();
}

function formatRecentCommands(commands: unknown): string {
  if (!Array.isArray(commands) || commands.length === 0) return "-";
  return commands
    .map((entry) => {
      if (!entry || typeof entry !== "object") return "";
      const row = entry as Record<string, unknown>;
      return `${sanitizeStatusCell(String(row.command ?? ""))} (x${String(row.repeatCount ?? 1)})`;
    })
    .filter(Boolean)
    .join("; ");
}

function formatActiveChildProcesses(info: unknown): string {
  if (!info || typeof info !== "object") return "-";
  const record = info as Record<string, unknown>;
  if (record.available === false) return "unavailable";
  const processes = Array.isArray(record.processes) ? (record.processes as Record<string, unknown>[]) : [];
  if (processes.length === 0) return "-";
  return processes
    .map(
      (proc) =>
        `[${String(proc.category ?? "other")}] pid=${String(proc.pid ?? "-")} ${sanitizeStatusCell(String(proc.command ?? ""))}`,
    )
    .join("; ");
}

function renderSessionProgressLines(session: Record<string, unknown>): readonly string[] {
  const summary = session.progressSummary as Record<string, unknown> | undefined;
  if (!summary || typeof summary !== "object") return [];
  return [
    `elapsed-sec: ${String(summary.elapsedSec ?? "-")}`,
    `since-last-worktree-change-sec: ${summary.sinceLastWorktreeChangeSec === null || summary.sinceLastWorktreeChangeSec === undefined ? "-" : String(summary.sinceLastWorktreeChangeSec)}`,
    `recent-commands: ${formatRecentCommands(summary.recentCommands)}${summary.suspectedPollingLoop === true ? " [suspected-polling-loop]" : ""}`,
    `active-child-processes: ${formatActiveChildProcesses(summary.activeChildProcesses)}`,
  ];
}

function renderSingleRuntimeSession(session: Record<string, unknown>): string {
  const activity = session.activity as Record<string, unknown>,
    providerUnreachable = activity.providerUnreachable as Record<string, unknown> | undefined,
    cancelledBy = activity.cancelledBy as Record<string, unknown> | undefined,
    cancelPrincipal = cancelledBy?.principal as Record<string, unknown> | undefined,
    cancelExecutor = cancelledBy?.executor as Record<string, unknown> | null | undefined,
    attemptChain = session.attemptChain as Record<string, unknown> | undefined,
    attempts = Array.isArray(attemptChain?.attempts) ? (attemptChain.attempts as Record<string, unknown>[]) : [];
  return [
    `session: ${session.runtimeSessionId}`,
    `instance: ${session.instanceId}`,
    `provider-session: ${session.providerSessionId ?? "-"}`,
    `lifecycle: ${renderLifecyclePhase(session.lifecycle)}`,
    `outcome: ${activity.outcome ?? "-"}`,
    `result: ${activity.resultRef ?? "-"}`,
    ...(providerUnreachable
      ? [
          `provider: ${String(providerUnreachable.state)}`,
          `last-progress: ${String(providerUnreachable.lastProgressAt)}`,
          `provider-error-at: ${String(providerUnreachable.lastErrorAt)}`,
          `provider-error: ${String(providerUnreachable.lastError)}`,
        ]
      : []),
    ...(cancelledBy
      ? [
          `cancelled-by-principal: ${String(cancelPrincipal?.personId ?? "-")}`,
          `cancelled-by-executor: ${String(cancelExecutor?.id ?? "-")}`,
        ]
      : []),
    ...renderSessionPermissionLines(session),
    ...renderSessionProgressLines(session),
    ...(attempts.length
      ? [
          `attempt-group: ${String(attemptChain?.attemptGroupId)}`,
          "ATTEMPT\tPROVIDER\tMODEL\tCLASSIFICATION\tLIFECYCLE\tREASON",
          ...attempts.map((attempt) => {
            const provider = attempt.provider as Record<string, unknown>;
            return [
              attempt.attemptIndex,
              provider.instance,
              provider.model ?? "-",
              attempt.classification ?? "-",
              renderLifecyclePhase(attempt.lifecycle),
              attempt.reason ?? "-",
            ]
              .map(String)
              .join("\t");
          }),
        ]
      : []),
  ].join("\n");
}

function renderRuntimeSessionTableRow(session: Record<string, unknown>, includeProgress: boolean): string {
  const activity = session.activity as Record<string, unknown>,
    providerUnreachable = activity.providerUnreachable as Record<string, unknown> | undefined,
    summary = session.progressSummary as Record<string, unknown> | undefined;
  const baseCells = [
    session.runtimeSessionId,
    session.instanceId,
    renderLifecyclePhase(session.lifecycle),
    providerUnreachable?.state ?? "-",
    activity.outcome ?? "-",
    activity.resultRef ?? "-",
  ];
  if (includeProgress) {
    baseCells.push(
      summary ? String(summary.elapsedSec ?? "-") : "-",
      summary && summary.sinceLastWorktreeChangeSec !== null && summary.sinceLastWorktreeChangeSec !== undefined
        ? String(summary.sinceLastWorktreeChangeSec)
        : "-",
      summary
        ? `${formatRecentCommands(summary.recentCommands)}${summary.suspectedPollingLoop === true ? " [suspected-polling-loop]" : ""}`
        : "-",
      summary ? formatActiveChildProcesses(summary.activeChildProcesses) : "-",
    );
  }
  return baseCells.map(String).join("\t");
}

export function renderRuntimeStatus(value: JsonObject): string {
  if (value.session && typeof value.session === "object") {
    return renderSingleRuntimeSession(value.session as Record<string, unknown>);
  }
  const sessions = Array.isArray(value.sessions) ? (value.sessions as Record<string, unknown>[]) : [];
  if (!sessions.length) return "No runtime sessions.";
  const includeProgress = sessions.some((session) => session.progressSummary !== undefined);
  return [
    includeProgress
      ? "SESSION\tINSTANCE\tLIFECYCLE\tACTIVITY\tOUTCOME\tRESULT\tELAPSED_SEC\tWORKTREE_CHANGE_SEC\tRECENT_COMMANDS\tCHILD_PROCESSES"
      : "SESSION\tINSTANCE\tLIFECYCLE\tACTIVITY\tOUTCOME\tRESULT",
    ...sessions.map((session) => renderRuntimeSessionTableRow(session, includeProgress)),
  ].join("\n");
}

export function runtimeRejected(command: string, code: string, hint: string): JsonObject {
  return cliFailure(command, code, hint);
}
