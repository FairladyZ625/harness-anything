import {
  runtimeExecutionLifetimeMs,
  type AuthorizationGrant,
  type AuthorizationPolicyGroup,
  type RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
export interface BuiltinUser {
  readonly userId: string;
  readonly personId: string;
  readonly username: string;
  readonly email: string;
  readonly displayName: string;
  readonly passwordSalt: string;
  readonly passwordHash: string;
}
export interface BuiltinSessionRecord {
  /** Present only for a dispatch credential, never an interactive owner session. */
  readonly executionPrincipal?: RuntimeExecutionPrincipal;
  readonly tokenHash: string;
  readonly personId: string;
  readonly subject: string;
  readonly expiresAt: number;
  readonly sessionExpiresAt: number | null;
  readonly roles: readonly string[];
}
export interface BuiltinState {
  readonly schema: "harness-builtin-identity/v2";
  readonly centerTokenHashes: readonly string[];
  readonly owner?: BuiltinUser;
  readonly sessions: readonly BuiltinSessionRecord[];
  readonly repositoryOwners: Readonly<Record<string, string>>;
  readonly sessionLifetimeSeconds: number;
  readonly policyGroups?: readonly AuthorizationPolicyGroup[];
  /** Stored grants replace the initial owner's derived grants once policy is edited. */
  readonly grants?: readonly (AuthorizationGrant & { readonly scopes: readonly string[] })[];
}
export interface BuiltinConfig {
  readonly schema: "harness-builtin-rbac/v1";
  readonly mode: "builtin";
  readonly url: string;
}

export const builtinSessionLifetimeBounds = Object.freeze({
  defaultSeconds: 21_600,
  minimumSeconds: 300,
  maximumSeconds: 2_592_000,
});
export const builtinConfig = (userRoot: string): BuiltinConfig => ({
  schema: "harness-builtin-rbac/v1",
  mode: "builtin",
  url: builtinAuthorityUrl(userRoot),
});
export function builtinAuthorityUrl(userRoot: string): string {
  return `builtin://local/${Buffer.from(path.resolve(userRoot), "utf8").toString("base64url")}`;
}
export function userRootFromBuiltinUrl(url: string): string | undefined {
  if (!url.startsWith("builtin://local/")) return undefined;
  const encodedUrl = url.slice("builtin://local/".length);
  if (!encodedUrl || !/^[A-Za-z0-9_-]+$/u.test(encodedUrl)) return undefined;
  const encoded = encodedUrl.replace(/-/gu, "+").replace(/_/gu, "/"),
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  if (!decoded || !path.isAbsolute(decoded) || Buffer.from(decoded, "utf8").toString("base64url") !== encodedUrl)
    return undefined;
  return decoded;
}
export function stateFile(userRoot: string): string {
  return path.join(userRoot, "rbac", "builtin-state.json");
}
export function sessionFile(userRoot: string): string {
  return path.join(userRoot, "rbac", "builtin-session.json");
}
export function defaultState(): BuiltinState {
  return {
    schema: "harness-builtin-identity/v2",
    centerTokenHashes: [],
    sessions: [],
    repositoryOwners: {},
    sessionLifetimeSeconds: builtinSessionLifetimeBounds.defaultSeconds,
  };
}
export const builtinSessionRetentionBounds = Object.freeze({
  maxSessions: 512,
  executionGraceMs: runtimeExecutionLifetimeMs,
});

/**
 * Removes expired human sessions immediately, removes expired execution sessions past their
 * host-settlement grace window, and enforces a hard capacity ceiling so `builtin-state.json`
 * stays bounded over long-lived daemon lifetimes.
 */
export function pruneExpiredSessions(
  sessions: readonly BuiltinSessionRecord[],
  nowMs = Date.now(),
  options: { readonly maxSessions?: number; readonly executionGraceMs?: number } = {},
): readonly BuiltinSessionRecord[] {
  const maxSessions = Math.max(1, options.maxSessions ?? builtinSessionRetentionBounds.maxSessions);
  const executionGraceMs = Math.max(0, options.executionGraceMs ?? builtinSessionRetentionBounds.executionGraceMs);
  const live: BuiltinSessionRecord[] = [];
  const graceExecution: BuiltinSessionRecord[] = [];
  for (const session of sessions) {
    if (session.executionPrincipal === undefined) {
      if (session.expiresAt > nowMs && (session.sessionExpiresAt === null || session.sessionExpiresAt > nowMs)) {
        live.push(session);
      }
      continue;
    }
    if (session.expiresAt > nowMs) {
      live.push(session);
    } else if (session.expiresAt + executionGraceMs > nowMs) {
      graceExecution.push(session);
    }
  }
  if (live.length >= maxSessions) return live.slice(live.length - maxSessions);
  const remainingBudget = maxSessions - live.length;
  const keptGrace =
    graceExecution.length > remainingBudget
      ? graceExecution.slice(graceExecution.length - remainingBudget)
      : graceExecution;
  return [...keptGrace, ...live];
}

interface StatCachedBuiltinState {
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
  readonly ino: bigint;
  readonly state: BuiltinState;
}

/** Instance-scoped stat-validated cache avoiding repeated synchronous JSON.parse on every RPC. */
export class BuiltinStateCache {
  #cached: StatCachedBuiltinState | undefined;

  read(userRoot: string): BuiltinState {
    const file = stateFile(userRoot);
    let stat;
    try {
      stat = statSync(file, { bigint: true });
    } catch {
      this.#cached = undefined;
      return defaultState();
    }
    if (
      this.#cached &&
      this.#cached.mtimeNs === stat.mtimeNs &&
      this.#cached.ctimeNs === stat.ctimeNs &&
      this.#cached.size === stat.size &&
      this.#cached.ino === stat.ino
    ) {
      return this.#cached.state;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BuiltinState;
    if (parsed.schema !== "harness-builtin-identity/v2")
      throw Object.assign(new Error("The built-in identity state format is unsupported."), {
        code: "rbac_state_invalid",
      });
    this.#cached = {
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
      ino: stat.ino,
      state: parsed,
    };
    return parsed;
  }

  write(userRoot: string, state: BuiltinState, nowMs = Date.now()): BuiltinState {
    const pruned: BuiltinState = {
      ...state,
      sessions: pruneExpiredSessions(state.sessions, nowMs),
    };
    writeState(userRoot, pruned, nowMs);
    const file = stateFile(userRoot);
    try {
      const stat = statSync(file, { bigint: true });
      this.#cached = {
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        size: stat.size,
        ino: stat.ino,
        state: pruned,
      };
    } catch {
      this.#cached = undefined;
    }
    return pruned;
  }

  invalidate(): void {
    this.#cached = undefined;
  }
}

export function readState(userRoot: string): BuiltinState {
  const file = stateFile(userRoot);
  if (!existsSync(file)) return defaultState();
  const parsed = JSON.parse(readFileSync(file, "utf8")) as BuiltinState;
  if (parsed.schema !== "harness-builtin-identity/v2")
    throw Object.assign(new Error("The built-in identity state format is unsupported."), {
      code: "rbac_state_invalid",
    });
  return parsed;
}
export function writeState(userRoot: string, state: BuiltinState, nowMs = Date.now()): void {
  const root = path.join(userRoot, "rbac"),
    file = stateFile(userRoot),
    temporary = `${file}.${process.pid}.${randomUUID()}.tmp`,
    pruned: BuiltinState = {
      ...state,
      sessions: pruneExpiredSessions(state.sessions, nowMs),
    };
  /* @gate-identity state-store/runtime-instance.builtin-identity */ mkdirSync(root, { recursive: true, mode: 0o700 });
  /* @gate-identity state-store/runtime-instance.builtin-identity */ writeFileSync(
    temporary,
    `${JSON.stringify(pruned, null, 2)}\n`,
    { mode: 0o600 },
  );
  chmodSync(temporary, 0o600);
  /* @gate-identity state-store/runtime-instance.builtin-identity */ renameSync(temporary, file);
  chmodSync(file, 0o600);
}
export function ensureBuiltinConfig(userRoot: string): BuiltinConfig {
  const root = path.join(userRoot, "rbac"),
    file = path.join(root, "config.json"),
    config = builtinConfig(userRoot);
  /* @gate-identity state-store/runtime-instance.builtin-identity */ mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    /* @gate-identity state-store/runtime-instance.builtin-identity */ writeFileSync(
      file,
      `${JSON.stringify(config, null, 2)}\n`,
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);
  }
  if (!existsSync(stateFile(userRoot))) writeState(userRoot, defaultState());
  return config;
}
export function hashSecret(
  value: string,
  salt = randomBytes(16).toString("hex"),
): { readonly salt: string; readonly hash: string } {
  return { salt, hash: scryptSync(value, salt, 32).toString("hex") };
}
export function verifySecret(value: string, salt: string, expected: string): boolean {
  try {
    const actual = scryptSync(value, salt, 32),
      wanted = Buffer.from(expected, "hex");
    return actual.length === wanted.length && timingSafeEqual(actual, wanted);
  } catch {
    return false;
  }
}
export function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
export function opaqueToken(prefix: string): string {
  return `${prefix}.${randomBytes(32).toString("base64url")}`;
}
export function findSession(state: BuiltinState, token: string): BuiltinSessionRecord | undefined {
  const hash = hashToken(token),
    found = state.sessions.find((session) => session.executionPrincipal === undefined && session.tokenHash === hash);
  return found &&
    found.expiresAt > Date.now() &&
    (found.sessionExpiresAt === null || found.sessionExpiresAt > Date.now())
    ? found
    : undefined;
}
