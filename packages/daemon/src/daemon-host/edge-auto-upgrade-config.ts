import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeFileDurably } from "@harness-anything/storage";
import {
  edgeUpgradeStateOutcomeWords,
  type EdgeAutoUpgradePhase,
  type EdgeUpgradeStateOutcome,
} from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { daemonProcessAlive, readLockPid } from "./daemon-singleton.ts";

export const EDGE_AUTO_UPGRADE_POLICY_SCHEMA = "edge-auto-upgrade/v1" as const;
export const DEFAULT_EDGE_AUTO_UPGRADE_STABILIZE_DELAY_MS = 60_000;
export const MAX_EDGE_AUTO_UPGRADE_DELAY_MS = 86_400_000;
export const DEFAULT_EDGE_AUTO_UPGRADE_MAX_ATTEMPTS = 2;
export const MAX_EDGE_AUTO_UPGRADE_ATTEMPTS = 10;
export const DEFAULT_EDGE_AUTO_UPGRADE_RETRY_BACKOFF_MS = 300_000;
const FULL_COMMIT_HEX_PATTERN = /^[0-9a-f]{40}$/u;
const COMMIT_PREFIX_HEX_PATTERN = /^[0-9a-f]{7,40}$/u;

export interface EdgeAutoUpgradeBlockedCommit {
  readonly commit: string;
  readonly attempts: number;
  readonly lastFailureCode: string;
  readonly lastFailureHint: string;
  readonly blockedAt: string;
  readonly nextRetryAt: string | null;
  readonly circuitBroken: boolean;
}

export interface EdgeAutoUpgradeAttemptRecord {
  readonly targetCommit: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly outcome: EdgeUpgradeStateOutcome;
  readonly code?: string;
  readonly hint?: string;
}

export interface EdgeAutoUpgradePolicy {
  readonly schema: typeof EDGE_AUTO_UPGRADE_POLICY_SCHEMA;
  readonly enabled: boolean;
  readonly stabilizeDelayMs: number;
  readonly maxAttemptsPerCommit: number;
  readonly retryBackoffMs: number;
  readonly blockedCommits: readonly EdgeAutoUpgradeBlockedCommit[];
  readonly lastAttempt: EdgeAutoUpgradeAttemptRecord | null;
}

export type EdgeAutoUpgradeDiagnostic = "missing" | "invalid_json" | "invalid_policy" | "valid";

export interface EdgeAutoUpgradePersistedDiagnostic {
  readonly decision: EdgeAutoUpgradePhase | "launched" | "launch_failed" | "upgraded" | "rolled_back" | "failed";
  readonly targetCommit: string | null;
  readonly reason: string;
  readonly observedAt: string;
}

export const DEFAULT_EDGE_AUTO_UPGRADE_POLICY: EdgeAutoUpgradePolicy = Object.freeze({
  schema: EDGE_AUTO_UPGRADE_POLICY_SCHEMA,
  enabled: false,
  stabilizeDelayMs: DEFAULT_EDGE_AUTO_UPGRADE_STABILIZE_DELAY_MS,
  maxAttemptsPerCommit: DEFAULT_EDGE_AUTO_UPGRADE_MAX_ATTEMPTS,
  retryBackoffMs: DEFAULT_EDGE_AUTO_UPGRADE_RETRY_BACKOFF_MS,
  blockedCommits: [],
  lastAttempt: null,
});

export function edgeAutoUpgradeConfigPath(userRoot: string): string {
  return path.join(path.resolve(userRoot), "edge-auto-upgrade.json");
}

export function edgeAutoUpgradeLockPath(userRoot: string): string {
  return path.join(path.resolve(userRoot), "edge-auto-upgrade.lock");
}

export function edgeAutoUpgradeDiagnosticsPath(userRoot: string): string {
  return path.join(path.resolve(userRoot), "edge-auto-upgrade-diagnostics.json");
}

export function isEdgeUpgradeLockHeld(userRoot: string): boolean {
  const pid = readLockPid(edgeAutoUpgradeLockPath(userRoot));
  return pid !== null && daemonProcessAlive(pid);
}

export function readEdgeAutoUpgradeDiagnostics(userRoot: string): readonly EdgeAutoUpgradePersistedDiagnostic[] {
  const file = edgeAutoUpgradeDiagnosticsPath(userRoot);
  if (!existsSync(file)) return [];
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `edge auto-upgrade diagnostics must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(value)) throw new Error("edge auto-upgrade diagnostics must be an array");
  const rows: EdgeAutoUpgradePersistedDiagnostic[] = [];
  for (const row of value) {
    if (row === null || typeof row !== "object") continue;
    const candidate = row as Record<string, unknown>;
    if (
      typeof candidate.decision === "string" &&
      (typeof candidate.targetCommit === "string" || candidate.targetCommit === null) &&
      typeof candidate.reason === "string" &&
      typeof candidate.observedAt === "string"
    ) {
      rows.push(candidate as unknown as EdgeAutoUpgradePersistedDiagnostic);
    }
  }
  return rows;
}

export function recordEdgeAutoUpgradeDiagnostic(userRoot: string, row: EdgeAutoUpgradePersistedDiagnostic): void {
  const rows = [...readEdgeAutoUpgradeDiagnostics(userRoot), row].slice(-200);
  writeFileDurably(edgeAutoUpgradeDiagnosticsPath(userRoot), `${JSON.stringify(rows, null, 2)}\n`, 0o600);
}

export function readEdgeAutoUpgradePolicy(userRoot: string): {
  readonly policy: EdgeAutoUpgradePolicy;
  readonly diagnostic: EdgeAutoUpgradeDiagnostic;
  readonly error?: string;
} {
  const file = edgeAutoUpgradeConfigPath(userRoot);
  if (!existsSync(file)) return { policy: DEFAULT_EDGE_AUTO_UPGRADE_POLICY, diagnostic: "missing" };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return {
      policy: DEFAULT_EDGE_AUTO_UPGRADE_POLICY,
      diagnostic: "invalid_json",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    return { policy: parseEdgeAutoUpgradePolicy(value), diagnostic: "valid" };
  } catch (error) {
    return {
      policy: DEFAULT_EDGE_AUTO_UPGRADE_POLICY,
      diagnostic: "invalid_policy",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function writeEdgeAutoUpgradePolicy(userRoot: string, value: EdgeAutoUpgradePolicy): EdgeAutoUpgradePolicy {
  const policy = parseEdgeAutoUpgradePolicy(value);
  writeFileDurably(edgeAutoUpgradeConfigPath(userRoot), `${JSON.stringify(policy, null, 2)}\n`, 0o600);
  return policy;
}

export function parseEdgeAutoUpgradePolicy(value: unknown): EdgeAutoUpgradePolicy {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("edge auto-upgrade policy must be an object");
  const row = value as Record<string, unknown>;
  const allowedKeys = [
    "schema",
    "enabled",
    "stabilizeDelayMs",
    "maxAttemptsPerCommit",
    "retryBackoffMs",
    "blockedCommits",
    "lastAttempt",
  ];
  if (Object.keys(row).some((key) => !allowedKeys.includes(key))) throw new Error("unknown policy field");
  if (row.schema !== EDGE_AUTO_UPGRADE_POLICY_SCHEMA)
    throw new Error(`schema must be ${EDGE_AUTO_UPGRADE_POLICY_SCHEMA}`);
  if (typeof row.enabled !== "boolean") throw new Error("enabled must be boolean");
  const stabilizeDelayMs = boundedInt(row.stabilizeDelayMs, 0, MAX_EDGE_AUTO_UPGRADE_DELAY_MS, "stabilizeDelayMs");
  const maxAttemptsPerCommit = boundedInt(
    row.maxAttemptsPerCommit,
    1,
    MAX_EDGE_AUTO_UPGRADE_ATTEMPTS,
    "maxAttemptsPerCommit",
  );
  const retryBackoffMs = boundedInt(row.retryBackoffMs, 0, MAX_EDGE_AUTO_UPGRADE_DELAY_MS, "retryBackoffMs");
  if (!Array.isArray(row.blockedCommits)) throw new Error("blockedCommits must be an array");
  const seenCommits = new Set<string>();
  const blockedCommits = row.blockedCommits.map((entry, index) => {
    const parsed = parseBlockedCommit(entry, index);
    if (seenCommits.has(parsed.commit)) throw new Error(`duplicate blockedCommits entry for ${parsed.commit}`);
    seenCommits.add(parsed.commit);
    return parsed;
  });
  const lastAttempt = row.lastAttempt === null ? null : parseAttemptRecord(row.lastAttempt);
  return {
    schema: EDGE_AUTO_UPGRADE_POLICY_SCHEMA,
    enabled: row.enabled,
    stabilizeDelayMs,
    maxAttemptsPerCommit,
    retryBackoffMs,
    blockedCommits,
    lastAttempt,
  };
}

export function applyEdgeAutoUpgradeOperation(
  userRoot: string,
  operation: "enable" | "disable" | "unblock",
  options: { readonly commit?: string; readonly stabilizeDelayMs?: number; readonly now?: string } = {},
): { readonly policy: EdgeAutoUpgradePolicy; readonly unblockedCommits: readonly string[] } {
  const loaded = readEdgeAutoUpgradePolicy(userRoot);
  const base = loaded.diagnostic === "valid" ? loaded.policy : DEFAULT_EDGE_AUTO_UPGRADE_POLICY;
  if (operation === "enable") {
    const delayMs =
      options.stabilizeDelayMs !== undefined
        ? boundedInt(options.stabilizeDelayMs, 0, MAX_EDGE_AUTO_UPGRADE_DELAY_MS, "stabilizeDelayMs")
        : base.stabilizeDelayMs;
    return {
      policy: writeEdgeAutoUpgradePolicy(userRoot, { ...base, enabled: true, stabilizeDelayMs: delayMs }),
      unblockedCommits: [],
    };
  }
  if (operation === "disable") {
    return {
      policy: writeEdgeAutoUpgradePolicy(userRoot, { ...base, enabled: false }),
      unblockedCommits: [],
    };
  }
  const commitFilter = options.commit?.trim().toLowerCase();
  if (commitFilter !== undefined && !COMMIT_PREFIX_HEX_PATTERN.test(commitFilter)) {
    throw new Error("commit must be a 7-40 character hex SHA");
  }
  const removed: string[] = [];
  const remaining = base.blockedCommits.filter((entry) => {
    const matches = commitFilter === undefined || entry.commit.startsWith(commitFilter);
    if (matches) removed.push(entry.commit);
    return !matches;
  });
  const updated = writeEdgeAutoUpgradePolicy(userRoot, { ...base, blockedCommits: remaining });
  return { policy: updated, unblockedCommits: removed };
}

export function recordBlockedCommitFailure(
  userRoot: string,
  input: {
    readonly targetCommit: string;
    readonly code: string;
    readonly hint: string;
    readonly hardBlocked: boolean;
    readonly outcome: EdgeUpgradeStateOutcome;
    readonly startedAt?: string;
    readonly now?: string;
  },
): EdgeAutoUpgradePolicy {
  const normalizedCommit = normalizeFullSha(input.targetCommit);
  const nowIso = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const loaded = readEdgeAutoUpgradePolicy(userRoot);
  const base = loaded.diagnostic === "valid" ? loaded.policy : DEFAULT_EDGE_AUTO_UPGRADE_POLICY;
  const existing = base.blockedCommits.find((entry) => entry.commit === normalizedCommit);
  const attempts = (existing?.attempts ?? 0) + 1;
  const circuitBroken = input.hardBlocked || attempts >= base.maxAttemptsPerCommit;
  let nextRetryAt: string | null = null;
  if (!circuitBroken && Number.isFinite(nowMs)) {
    nextRetryAt = new Date(nowMs + base.retryBackoffMs).toISOString();
  }
  const nextEntry: EdgeAutoUpgradeBlockedCommit = {
    commit: normalizedCommit,
    attempts,
    lastFailureCode: input.code,
    lastFailureHint: input.hint,
    blockedAt: nowIso,
    nextRetryAt,
    circuitBroken,
  };
  const blockedCommits = [...base.blockedCommits.filter((entry) => entry.commit !== normalizedCommit), nextEntry];
  const lastAttempt: EdgeAutoUpgradeAttemptRecord = {
    targetCommit: normalizedCommit,
    startedAt: input.startedAt ?? nowIso,
    finishedAt: nowIso,
    outcome: input.outcome,
    code: input.code,
    hint: input.hint,
  };
  return writeEdgeAutoUpgradePolicy(userRoot, { ...base, blockedCommits, lastAttempt });
}

export function recordEdgeAutoUpgradeAttempt(
  userRoot: string,
  attempt: EdgeAutoUpgradeAttemptRecord,
): EdgeAutoUpgradePolicy | null {
  const loaded = readEdgeAutoUpgradePolicy(userRoot);
  if (loaded.diagnostic !== "valid" && !existsSync(edgeAutoUpgradeConfigPath(userRoot))) {
    return null;
  }
  const base = loaded.diagnostic === "valid" ? loaded.policy : DEFAULT_EDGE_AUTO_UPGRADE_POLICY;
  return writeEdgeAutoUpgradePolicy(userRoot, { ...base, lastAttempt: attempt });
}

function parseBlockedCommit(value: unknown, index: number): EdgeAutoUpgradeBlockedCommit {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`blockedCommits[${index}] must be an object`);
  const row = value as Record<string, unknown>;
  const allowedKeys = [
    "commit",
    "attempts",
    "lastFailureCode",
    "lastFailureHint",
    "blockedAt",
    "nextRetryAt",
    "circuitBroken",
  ];
  if (Object.keys(row).some((key) => !allowedKeys.includes(key)))
    throw new Error(`unknown blockedCommits[${index}] field`);
  const commit = normalizeFullSha(row.commit, `blockedCommits[${index}].commit`);
  const attempts = boundedInt(row.attempts, 1, 1000, `blockedCommits[${index}].attempts`);
  if (typeof row.lastFailureCode !== "string" || row.lastFailureCode.trim().length === 0)
    throw new Error(`blockedCommits[${index}].lastFailureCode must be a non-empty string`);
  if (typeof row.lastFailureHint !== "string")
    throw new Error(`blockedCommits[${index}].lastFailureHint must be a string`);
  const blockedAt = validIsoTimestamp(row.blockedAt, `blockedCommits[${index}].blockedAt`);
  let nextRetryAt: string | null = null;
  if (row.nextRetryAt !== null) {
    nextRetryAt = validIsoTimestamp(row.nextRetryAt, `blockedCommits[${index}].nextRetryAt`);
  }
  if (typeof row.circuitBroken !== "boolean") throw new Error(`blockedCommits[${index}].circuitBroken must be boolean`);
  return {
    commit,
    attempts,
    lastFailureCode: row.lastFailureCode,
    lastFailureHint: row.lastFailureHint,
    blockedAt,
    nextRetryAt,
    circuitBroken: row.circuitBroken,
  };
}

function parseAttemptRecord(value: unknown): EdgeAutoUpgradeAttemptRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("lastAttempt must be an object or null");
  const row = value as Record<string, unknown>;
  const allowedKeys = ["targetCommit", "startedAt", "finishedAt", "outcome", "code", "hint"];
  if (Object.keys(row).some((key) => !allowedKeys.includes(key))) throw new Error("unknown lastAttempt field");
  const targetCommit = normalizeFullSha(row.targetCommit, "lastAttempt.targetCommit");
  const startedAt = validIsoTimestamp(row.startedAt, "lastAttempt.startedAt");
  const finishedAt = row.finishedAt === null ? null : validIsoTimestamp(row.finishedAt, "lastAttempt.finishedAt");
  const outcome = row.outcome;
  if (typeof outcome !== "string" || !edgeUpgradeStateOutcomeWords.includes(outcome as EdgeUpgradeStateOutcome)) {
    throw new Error("lastAttempt.outcome is invalid");
  }
  if (row.code !== undefined && typeof row.code !== "string") throw new Error("lastAttempt.code must be a string");
  if (row.hint !== undefined && typeof row.hint !== "string") throw new Error("lastAttempt.hint must be a string");
  return {
    targetCommit,
    startedAt,
    finishedAt,
    outcome: outcome as EdgeUpgradeStateOutcome,
    ...(row.code !== undefined ? { code: row.code } : {}),
    ...(row.hint !== undefined ? { hint: row.hint } : {}),
  };
}

function normalizeFullSha(value: unknown, field = "commit"): string {
  if (typeof value !== "string") throw new Error(`${field} must be a 40-char hex SHA`);
  const normalized = value.trim().toLowerCase();
  if (!FULL_COMMIT_HEX_PATTERN.test(normalized)) throw new Error(`${field} must be a 40-char hex SHA`);
  return normalized;
}

function boundedInt(value: unknown, min: number, max: number, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max)
    throw new Error(`${field} must be an integer from ${min} to ${max}`);
  return Number(value);
}

function validIsoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error(`${field} must be a valid ISO timestamp`);
  return value;
}
