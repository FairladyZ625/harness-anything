import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  localUserDaemonEndpoint,
  readRegisteredRepos,
  resolveLocalDaemonTarget,
} from "@harness-anything/daemon/internal/client/local-daemon-target";
import { requestDaemonJsonRpcAt } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { daemonSocketProbe } from "@harness-anything/daemon/internal/daemon-singleton";
import {
  applyEdgeAutoUpgradeOperation,
  isEdgeUpgradeLockHeld,
  MAX_EDGE_AUTO_UPGRADE_DELAY_MS,
  readEdgeAutoUpgradeDiagnostics,
  readEdgeAutoUpgradePolicy,
} from "@harness-anything/daemon/internal/edge-auto-upgrade-config";
import { daemonProtocolCommands } from "@harness-anything/daemon/internal/protocol/daemon-protocol-commands";
import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { daemonFailure, daemonOption } from "./control-support.ts";

export type EdgeAutoUpgradeControl =
  | { readonly operation: "status" }
  | { readonly operation: "enable"; readonly stabilizeDelayMs?: number }
  | { readonly operation: "disable" }
  | { readonly operation: "unblock"; readonly commit?: string };

export function parseEdgeAutoUpgradeControl(args: readonly string[]): EdgeAutoUpgradeControl | string {
  const [operation, ...tokens] = args;
  const declaredInputs = daemonProtocolCommands.find((command) => command.id === "edge-auto-upgrade")?.inputs ?? [];
  if (operation !== "status" && operation !== "enable" && operation !== "disable" && operation !== "unblock") {
    return "Use `ha edge auto-upgrade status`, `enable`, `disable`, or `unblock`.";
  }
  const values = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--json") continue;
    if (["--user-root", "--daemon-id", "--root", "--repo"].includes(token)) {
      index += 1;
      if (!tokens[index] || tokens[index]!.startsWith("--")) return `${token} requires a value.`;
      continue;
    }
    if (!declaredInputs.some((input) => input.name === token)) return `Unknown edge auto-upgrade option: ${token}.`;
    const value = tokens[++index];
    if (!value || value.startsWith("--")) return `${token} requires a value.`;
    if (values.has(token)) return `Flag ${token} may only be specified once.`;
    values.set(token, value);
  }
  if (operation === "status" || operation === "disable") {
    if (values.size > 0) return `${operation} does not accept extra options.`;
    return { operation };
  }
  if (operation === "enable") {
    if (values.has("--commit")) return "enable does not accept --commit.";
    const rawDelay = values.get("--delay-ms");
    if (rawDelay === undefined) return { operation: "enable" };
    if (!/^(?:0|[1-9][0-9]*)$/u.test(rawDelay)) return "--delay-ms must be a non-negative integer.";
    const stabilizeDelayMs = Number(rawDelay);
    if (!Number.isSafeInteger(stabilizeDelayMs) || stabilizeDelayMs > MAX_EDGE_AUTO_UPGRADE_DELAY_MS) {
      return `--delay-ms must be an integer from 0 to ${MAX_EDGE_AUTO_UPGRADE_DELAY_MS}.`;
    }
    return { operation: "enable", stabilizeDelayMs };
  }
  if (values.has("--delay-ms")) return "unblock does not accept --delay-ms.";
  const commit = values.get("--commit")?.trim();
  if (commit !== undefined && !/^[0-9a-f]{7,40}$/iu.test(commit)) {
    return "--commit must be a 7-40 character hex SHA.";
  }
  return commit === undefined ? { operation: "unblock" } : { operation: "unblock", commit: commit.toLowerCase() };
}

export async function applyEdgeAutoUpgradeControl(
  control: EdgeAutoUpgradeControl,
  userRoot: string,
  configure: (payload: JsonObject) => Promise<JsonObject | null> = async () => null,
): Promise<JsonObject> {
  const payload: JsonObject = {
    operation: control.operation,
    ...(control.operation === "enable" && control.stabilizeDelayMs !== undefined
      ? { stabilizeDelayMs: control.stabilizeDelayMs }
      : {}),
    ...(control.operation === "unblock" && control.commit !== undefined ? { commit: control.commit } : {}),
  };
  const live = await configure(payload);
  if (live) return live;

  if (control.operation === "status") {
    const configured = readEdgeAutoUpgradePolicy(userRoot);
    return {
      ok: true,
      command: "edge-auto-upgrade-status",
      enabled: configured.policy.enabled,
      configuration: configured.diagnostic,
      ...(configured.error ? { configurationError: configured.error } : {}),
      decision: configured.diagnostic === "valid" && configured.policy.enabled ? "up_to_date" : "disabled",
      targetCommit: null,
      reason:
        configured.diagnostic !== "valid"
          ? `config_${configured.diagnostic}`
          : configured.policy.enabled
            ? "daemon_offline"
            : "auto_upgrade_disabled",
      lockHeld: isEdgeUpgradeLockHeld(userRoot),
      blockedCommits: configured.policy.blockedCommits as unknown as JsonObject[],
      lastAttempt: configured.policy.lastAttempt as unknown as JsonObject | null,
      stabilizeDelayMs: configured.policy.stabilizeDelayMs,
      maxAttemptsPerCommit: configured.policy.maxAttemptsPerCommit,
      activeRuntimeCount: 0,
      activeDispatchStreamCount: 0,
      recent: readEdgeAutoUpgradeDiagnostics(userRoot).slice(-20) as unknown as JsonObject[],
    };
  }

  const applied = applyEdgeAutoUpgradeOperation(userRoot, control.operation, {
    ...(control.operation === "enable" && control.stabilizeDelayMs !== undefined
      ? { stabilizeDelayMs: control.stabilizeDelayMs }
      : {}),
    ...(control.operation === "unblock" && control.commit !== undefined ? { commit: control.commit } : {}),
  });
  return {
    ok: true,
    command: `edge-auto-upgrade-${control.operation}`,
    activation: "next-attach",
    unblockedCommits: [...applied.unblockedCommits],
    enabled: applied.policy.enabled,
    configuration: "valid",
    decision: applied.policy.enabled ? "up_to_date" : "disabled",
    targetCommit: null,
    reason: applied.policy.enabled ? "daemon_offline" : "auto_upgrade_disabled",
    lockHeld: isEdgeUpgradeLockHeld(userRoot),
    blockedCommits: applied.policy.blockedCommits as unknown as JsonObject[],
    lastAttempt: applied.policy.lastAttempt as unknown as JsonObject | null,
    stabilizeDelayMs: applied.policy.stabilizeDelayMs,
    maxAttemptsPerCommit: applied.policy.maxAttemptsPerCommit,
    recent: readEdgeAutoUpgradeDiagnostics(userRoot).slice(-20) as unknown as JsonObject[],
  };
}

export function renderEdgeAutoUpgradeReceipt(receipt: JsonObject): string {
  const command = typeof receipt.command === "string" ? receipt.command : "edge-auto-upgrade";
  const enabled = receipt.enabled === true ? "enabled" : "disabled";
  const decision = typeof receipt.decision === "string" ? receipt.decision : "unknown";
  const target = typeof receipt.targetCommit === "string" ? receipt.targetCommit.slice(0, 12) : "none";
  const lines = [`${command}: ${enabled} (decision=${decision}, target=${target})`];
  if (typeof receipt.configuration === "string") {
    const delayMs = String(receipt.stabilizeDelayMs ?? 60000);
    const maxAttempts = String(receipt.maxAttemptsPerCommit ?? 2);
    const lockHeld = receipt.lockHeld === true ? "yes" : "no";
    lines.push(`  config: ${receipt.configuration} delayMs=${delayMs} maxAttempts=${maxAttempts} lockHeld=${lockHeld}`);
  }
  if (typeof receipt.reason === "string") lines.push(`  reason: ${receipt.reason}`);
  if (Array.isArray(receipt.unblockedCommits) && receipt.unblockedCommits.length > 0) {
    lines.push(`  unblocked: ${receipt.unblockedCommits.map((c) => String(c).slice(0, 12)).join(", ")}`);
  }
  if (Array.isArray(receipt.blockedCommits) && receipt.blockedCommits.length > 0) {
    for (const row of receipt.blockedCommits) {
      if (row && typeof row === "object") {
        const entry = row as Record<string, unknown>;
        const commit = String(entry.commit ?? "").slice(0, 12);
        const attempts = String(entry.attempts ?? 0);
        const circuitBroken = String(entry.circuitBroken ?? false);
        const code = String(entry.lastFailureCode ?? "unknown");
        lines.push(`  blocked: commit=${commit} attempts=${attempts} circuitBroken=${circuitBroken} code=${code}`);
      }
    }
  }
  if (receipt.lastAttempt && typeof receipt.lastAttempt === "object") {
    const attempt = receipt.lastAttempt as Record<string, unknown>;
    const targetCommit = String(attempt.targetCommit ?? "").slice(0, 12);
    const outcome = String(attempt.outcome ?? "unknown");
    const codeSuffix = attempt.code ? ` code=${String(attempt.code)}` : "";
    lines.push(`  lastAttempt: commit=${targetCommit} outcome=${outcome}${codeSuffix}`);
  }
  return lines.join("\n");
}

export async function runEdgeAutoUpgradeControl(
  argv: readonly string[],
  commandIndex: number,
  userRoot: string,
  daemonId: string,
  invokingRoot: string,
  finish: (receipt: Record<string, unknown>, exitCode: number) => number,
): Promise<number> {
  const parsed = parseEdgeAutoUpgradeControl(argv.slice(commandIndex + 2));
  if (typeof parsed === "string") return finish(daemonFailure("edge-auto-upgrade", "invalid_field", parsed), 2);
  const endpoint = await resolveAutoUpgradeEndpoint(argv, userRoot, daemonId, invokingRoot);
  const receipt = await applyEdgeAutoUpgradeControl(parsed, userRoot, async (payload) => {
    if (!(await daemonSocketProbe(endpoint))) return null;
    return await requestDaemonJsonRpcAt(endpoint, "daemon.edgeAutoUpgrade.configure", payload, 75);
  });
  if (argv.includes("--json")) return finish(receipt, receipt.ok === false ? 2 : 0);
  if (receipt.ok === false) return finish(receipt, 2);
  console.log(renderEdgeAutoUpgradeReceipt(receipt));
  return 0;
}

async function resolveAutoUpgradeEndpoint(
  argv: readonly string[],
  userRoot: string,
  daemonId: string,
  invokingRoot: string,
): Promise<string> {
  const repoIdOverride = daemonOption(argv, "--repo");
  if (process.env.HARNESS_DAEMON_RELAY === "1" || repoIdOverride || process.env.HARNESS_DAEMON_REPO_ID) {
    const target = await resolveLocalDaemonTarget({ rootDir: invokingRoot, repoIdOverride, userRoot, daemonId });
    return target.socketPath;
  }
  const canonical = (target: string): string => {
    const resolved = path.resolve(target);
    const nativePath = existsSync(resolved) ? realpathSync.native(resolved) : resolved;
    return process.platform === "win32" ? nativePath.toLowerCase() : nativePath;
  };
  const normalizedRoot = canonical(invokingRoot);
  const repos = await readRegisteredRepos(userRoot);
  for (const repo of repos) {
    if (repo.state !== "enabled" || repo.canonicalRoot === null) continue;
    const parent = canonical(repo.canonicalRoot);
    const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
    if (normalizedRoot === parent || normalizedRoot.startsWith(prefix)) {
      const target = await resolveLocalDaemonTarget({ rootDir: invokingRoot, userRoot, daemonId });
      return target.socketPath;
    }
  }
  return localUserDaemonEndpoint(userRoot, daemonId);
}
