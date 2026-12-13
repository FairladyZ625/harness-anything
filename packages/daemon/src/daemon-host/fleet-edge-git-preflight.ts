import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { lstatSync } from "node:fs";
import path from "node:path";
import { stat } from "node:fs/promises";
import { runProcessExitAsync } from "./process-port.ts";

export interface FleetRepositoryGitMetadata {
  readonly originUrl: string | null;
  /** Copyable center origin for join guidance; credentials are removed before it crosses the wire. */
  readonly originAddress?: string | null;
  readonly originPushUrls: readonly string[];
  readonly defaultBranch: string | null;
  readonly defaultBranchCommit: string | null;
}

export interface FleetEdgeGitPreflightInput {
  readonly rootDir: string;
  readonly center: {
    readonly originUrl?: string | null;
    readonly originPushUrls?: readonly string[];
    readonly defaultBranch?: string | null;
    readonly defaultBranchCommit?: string | null;
  };
  readonly operation: "edge sync" | "runtime dispatch";
}

const gitTimeoutMs = daemonProtocolFleetPolicy.defaultValue.fleet.gitTimeoutMs,
  gitFetchTimeoutMs = daemonProtocolFleetPolicy.defaultValue.fleet.gitFetchTimeoutMs,
  nonInteractiveGitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

export class FleetEdgeGitPreflightError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FleetEdgeGitPreflightError";
    this.code = code;
  }
}

async function gitText(rootDir: string, args: readonly string[], allowNonzero = false): Promise<string | null> {
  const result = await runProcessExitAsync("git", [...args], rootDir, nonInteractiveGitEnv, undefined, undefined, {
    timeoutMs: gitTimeoutMs,
  });
  if (result.exitCode !== 0) {
    if (allowNonzero) return null;
    throw new Error(`git ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function branchName(ref: string | null): string | null {
  if (!ref) return null;
  return ref.startsWith("origin/") ? ref.slice("origin/".length) : ref;
}

/** Canonical identity for a Git remote. Credentials and a trailing .git are never compared or printed. */
export function normalizeFleetGitRemote(value: string, rootDir?: string): string {
  const raw = value.trim();
  if (!raw) return "";
  const scp = raw.includes("://") ? null : /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/u.exec(raw);
  if (scp) return `git-remote://${scp[1]!.toLowerCase()}${normalizeRemotePath(scp[2]!)}`;
  try {
    const url = new URL(raw);
    if (url.protocol === "file:") return `git-file://${normalizeLocalPath(decodeURIComponent(url.pathname), rootDir)}`;
    return `git-remote://${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ""}${normalizeRemotePath(url.pathname)}`;
  } catch {
    return `git-file://${normalizeLocalPath(raw, rootDir)}`;
  }
}

export function isSupportedFleetGitRemote(value: string): boolean {
  const raw = value.trim();
  if (!raw || raw.length > 2_048 || /[\0\r\n]/u.test(raw) || raw.includes("::")) return false;
  if (path.isAbsolute(raw)) return true;
  const scp = raw.includes("://") ? null : /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/u.exec(raw);
  if (scp) return true;
  try {
    const url = new URL(raw);
    return (
      ["file:", "git:", "http:", "https:", "ssh:"].includes(url.protocol) &&
      (url.protocol === "file:" || url.hostname !== "")
    );
  } catch {
    return false;
  }
}

function fleetGitRemoteAddressForDisplay(value: string): string | null {
  const raw = value.trim();
  if (!isSupportedFleetGitRemote(raw)) return null;
  if (path.isAbsolute(raw)) return raw;
  if (!raw.includes("://")) {
    const scp = /^(?:([^@/:\s]+)(?::[^@/\s]*)?@)?([^:/\s]+):(.+)$/u.exec(raw);
    if (scp) return `${scp[1] ? `${scp[1]}@` : ""}${scp[2]}:${scp[3]}`;
    return raw;
  }
  const url = new URL(raw);
  url.password = "";
  if (url.protocol !== "ssh:") url.username = "";
  return url.toString();
}

function normalizeRemotePath(value: string): string {
  const path = value.replace(/^\/+|\/+$/gu, "").replace(/\.git$/u, "");
  return `/${path}`;
}

function normalizeLocalPath(value: string, rootDir?: string): string {
  const resolved = path.resolve(rootDir ?? process.cwd(), value);
  return resolved
    .replace(/\\+/gu, "/")
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "");
}

/** Reads the center checkout's registered origin and the branch head it currently knows. */
export async function readFleetCenterGitMetadata(rootDir: string): Promise<FleetRepositoryGitMetadata> {
  try {
    if (!rootDir) throw new Error("registered center repository root is unavailable");
    if (!(await stat(rootDir)).isDirectory()) throw new Error("registered repository root is not a directory");
    try {
      await stat(path.join(rootDir, ".git"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { originUrl: null, originPushUrls: [], defaultBranch: null, defaultBranchCommit: null };
    }
    await gitText(rootDir, ["rev-parse", "--show-toplevel"]);
    const remotes = await gitText(rootDir, ["remote"]);
    if (!remotes) return { originUrl: null, originPushUrls: [], defaultBranch: null, defaultBranchCommit: null };
    if (!remotes.split(/\s+/u).includes("origin")) throw new Error("configured Git remotes do not include origin");
    const origin = await gitText(rootDir, ["remote", "get-url", "origin"]);
    if (!origin) throw new Error("origin has no fetch URL");
    const pushUrlText = await gitText(rootDir, ["remote", "get-url", "--push", "--all", "origin"]);
    if (!pushUrlText) throw new Error("origin has no effective push URL");
    const pushUrls = pushUrlText
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((value) => normalizeFleetGitRemote(value, rootDir));
    if (pushUrls.length === 0) throw new Error("origin has no effective push URL");
    const remoteHead = branchName(
        await gitText(rootDir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], true),
      ),
      checkedOut = branchName(await gitText(rootDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], true)),
      defaultBranch = remoteHead ?? checkedOut;
    if (!defaultBranch) throw new Error("default branch cannot be resolved");
    const defaultBranchCommit =
      (await gitText(rootDir, ["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`], true)) ??
      (await gitText(rootDir, ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`], true));
    if (!defaultBranchCommit) throw new Error(`default branch ${defaultBranch} has no readable commit`);
    return {
      originUrl: normalizeFleetGitRemote(origin, rootDir),
      originAddress: fleetGitRemoteAddressForDisplay(origin),
      originPushUrls: pushUrls,
      defaultBranch,
      defaultBranchCommit,
    };
  } catch (error) {
    if (error instanceof FleetEdgeGitPreflightError) throw error;
    throw new FleetEdgeGitPreflightError(
      "center_git_metadata_unavailable",
      `Cannot verify the center repository Git configuration${rootDir ? ` at ${rootDir}` : ""}: ${error instanceof Error ? error.message : String(error)}. Repair the center repository Git metadata before joining or dispatching edge work.`,
    );
  }
}

/** Reads the local edge checkout's origin and its own default branch commit. */
export async function readFleetEdgeGitMetadata(rootDir: string): Promise<FleetRepositoryGitMetadata> {
  await gitText(rootDir, ["rev-parse", "--show-toplevel"]);
  const remotes = await gitText(rootDir, ["remote"]);
  if (!remotes || !remotes.split(/\s+/u).includes("origin"))
    return { originUrl: null, originPushUrls: [], defaultBranch: null, defaultBranchCommit: null };
  const origin = await gitText(rootDir, ["remote", "get-url", "origin"]);
  if (!origin) return { originUrl: null, originPushUrls: [], defaultBranch: null, defaultBranchCommit: null };
  const pushUrlText = await gitText(rootDir, ["remote", "get-url", "--push", "--all", "origin"]);
  if (!pushUrlText) throw new Error(`origin at ${rootDir} has no effective push URL`);
  const pushUrls = pushUrlText
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((value) => normalizeFleetGitRemote(value, rootDir)),
    remoteHead = branchName(
      await gitText(rootDir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], true),
    ),
    checkedOut = branchName(await gitText(rootDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], true)),
    defaultBranch = remoteHead ?? checkedOut,
    defaultBranchCommit = defaultBranch
      ? ((await gitText(rootDir, ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`], true)) ??
        (await gitText(rootDir, ["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`], true)))
      : null;
  return {
    originUrl: normalizeFleetGitRemote(origin, rootDir),
    originPushUrls: pushUrls,
    defaultBranch,
    defaultBranchCommit,
  };
}

export async function fleetEdgeRepositoryGitFailure(
  input: FleetEdgeGitPreflightInput,
): Promise<FleetEdgeGitPreflightError | null> {
  const operation = input.operation,
    center = input.center;
  if (
    center.originUrl === undefined ||
    center.originPushUrls === undefined ||
    center.defaultBranch === undefined ||
    center.defaultBranchCommit === undefined
  )
    return new FleetEdgeGitPreflightError(
      "center_git_metadata_unavailable",
      `Cannot start ${operation}: the center did not provide complete Git repository metadata. Repair the center Git configuration, then retry.`,
    );
  if (!center.originUrl) {
    if (center.originPushUrls.length === 0 && center.defaultBranch === null && center.defaultBranchCommit === null)
      return null;
    return new FleetEdgeGitPreflightError(
      "center_git_metadata_unavailable",
      `Cannot start ${operation}: the center's Git publish metadata is incomplete. Repair the center repository Git configuration, then retry.`,
    );
  }
  if (center.originPushUrls.length === 0)
    return new FleetEdgeGitPreflightError(
      "center_git_metadata_unavailable",
      `Cannot start ${operation}: the center did not provide a Git publish destination. Repair the center Git configuration, then retry.`,
    );
  let local: FleetRepositoryGitMetadata;
  try {
    local = await readFleetEdgeGitMetadata(input.rootDir);
  } catch (error) {
    return new FleetEdgeGitPreflightError(
      "edge_git_metadata_unavailable",
      `Cannot start ${operation}: Git metadata at ${input.rootDir} cannot be read: ${error instanceof Error ? error.message : String(error)}. Repair the edge checkout and retry.`,
    );
  }
  if (!local.originUrl)
    return new FleetEdgeGitPreflightError(
      "edge_origin_missing",
      `Cannot start ${operation}: ${input.rootDir} has no Git origin remote. Add origin pointing to the center repository, then retry; Harness will not change remotes automatically.`,
    );
  if (local.originPushUrls.length === 0)
    return new FleetEdgeGitPreflightError(
      "edge_push_url_mismatch",
      `Cannot start ${operation}: the edge origin has no effective push destination. Configure one, then retry; Harness will not change remotes automatically.`,
    );
  if (!center.defaultBranch || !center.defaultBranchCommit)
    return new FleetEdgeGitPreflightError(
      "center_default_branch_unavailable",
      `Cannot start ${operation}: the center has no known default branch head. Update the center checkout and retry.`,
    );
  if (local.defaultBranch !== center.defaultBranch)
    return new FleetEdgeGitPreflightError(
      "edge_default_branch_mismatch",
      `Cannot start ${operation}: the edge default branch is ${local.defaultBranch ?? "unknown"}, while the center uses ${center.defaultBranch}. Check out the center default branch and retry.`,
    );
  const configuredOrigin = await gitText(input.rootDir, ["remote", "get-url", "origin"]);
  if (!configuredOrigin || !isSupportedFleetGitRemote(configuredOrigin))
    return new FleetEdgeGitPreflightError(
      "edge_origin_mismatch",
      `Cannot start ${operation}: the edge origin uses an unsupported Git transport. Point origin at a repository with the center history, then retry; Harness will not change remotes automatically.`,
    );
  const fetched = await runProcessExitAsync(
    "git",
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "origin",
      `+refs/heads/${center.defaultBranch}:refs/remotes/origin/${center.defaultBranch}`,
    ],
    input.rootDir,
    nonInteractiveGitEnv,
    undefined,
    undefined,
    { timeoutMs: gitFetchTimeoutMs },
  ).catch(() => null);
  if (!fetched || fetched.exitCode !== 0)
    return new FleetEdgeGitPreflightError(
      "edge_default_branch_unverifiable",
      `Cannot start ${operation}: the edge could not fetch ${center.defaultBranch} from the matching origin. Run git -C ${input.rootDir} fetch origin ${center.defaultBranch}, then retry.`,
    );
  const remoteHead = await gitText(
      input.rootDir,
      ["rev-parse", "--verify", `refs/remotes/origin/${center.defaultBranch}^{commit}`],
      true,
    ),
    originContainsCenter = remoteHead
      ? await runProcessExitAsync(
          "git",
          ["merge-base", "--is-ancestor", center.defaultBranchCommit, remoteHead],
          input.rootDir,
          nonInteractiveGitEnv,
          undefined,
          undefined,
          { timeoutMs: gitTimeoutMs },
        ).catch(() => null)
      : null;
  if (!remoteHead || originContainsCenter?.exitCode !== 0)
    return new FleetEdgeGitPreflightError(
      "edge_origin_mismatch",
      `Cannot start ${operation}: the edge origin's ${center.defaultBranch} default branch history does not contain the center head ${center.defaultBranchCommit}. Point origin at a repository with that history, then retry; Harness will not change remotes automatically.`,
    );
  const [pushTargets, fetchTargets] = await Promise.all([
    gitText(input.rootDir, ["remote", "get-url", "--push", "--all", "origin"]),
    gitText(input.rootDir, ["remote", "get-url", "--all", "origin"]),
  ]);
  const configuredOrigins = new Set(
    (fetchTargets ?? "")
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((value) => value.trim()),
  );
  for (const target of (pushTargets ?? "").split(/\r?\n/u).filter(Boolean)) {
    if (!isSupportedFleetGitRemote(target))
      return new FleetEdgeGitPreflightError(
        "edge_push_url_mismatch",
        `Cannot start ${operation}: an edge origin push destination uses an unsupported Git transport. Configure an HTTPS, SSH, Git, or local repository address, then retry.`,
      );
    if (normalizeFleetGitRemote(target, input.rootDir) === local.originUrl && configuredOrigins.has(target.trim()))
      continue;
    const fetchedTarget = await runProcessExitAsync(
      "git",
      ["fetch", "--quiet", "--no-tags", target, `+refs/heads/${center.defaultBranch}`],
      input.rootDir,
      nonInteractiveGitEnv,
      undefined,
      undefined,
      { timeoutMs: gitFetchTimeoutMs },
    ).catch(() => null);
    if (!fetchedTarget || fetchedTarget.exitCode !== 0)
      return new FleetEdgeGitPreflightError(
        "edge_default_branch_unverifiable",
        `Cannot start ${operation}: the edge could not fetch ${center.defaultBranch} from its push destination. Check the network and retry.`,
      );
    const targetHead = await gitText(input.rootDir, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], true);
    if (!targetHead)
      return new FleetEdgeGitPreflightError(
        "edge_default_branch_unverifiable",
        `Cannot start ${operation}: the edge could not read ${center.defaultBranch} from its push destination. Retry after the remote is available.`,
      );
    const targetContainsCenter = await runProcessExitAsync(
      "git",
      ["merge-base", "--is-ancestor", center.defaultBranchCommit, targetHead],
      input.rootDir,
      nonInteractiveGitEnv,
      undefined,
      undefined,
      { timeoutMs: gitTimeoutMs },
    ).catch(() => null);
    if (!targetContainsCenter)
      return new FleetEdgeGitPreflightError(
        "edge_default_branch_unverifiable",
        `Cannot start ${operation}: the edge could not compare the push destination with the center history. Retry after Git is available.`,
      );
    if (targetContainsCenter.exitCode !== 0)
      return new FleetEdgeGitPreflightError(
        "edge_push_url_mismatch",
        `Cannot start ${operation}: an edge origin push destination does not contain the center ${center.defaultBranch} history. Point the push destination at the same repository history, then retry; Harness will not change remotes automatically.`,
      );
  }
  if (!local.defaultBranchCommit)
    return new FleetEdgeGitPreflightError(
      "edge_default_branch_unavailable",
      `Cannot start ${operation}: the edge default branch has no commit. Fetch ${center.defaultBranch} from origin, then retry.`,
    );
  const localOnly = await gitText(
    input.rootDir,
    ["rev-list", "--count", `${remoteHead}..${local.defaultBranchCommit}`],
    true,
  );
  if (localOnly === null)
    return new FleetEdgeGitPreflightError(
      "edge_default_branch_unverifiable",
      `Cannot start ${operation}: Git could not compare the edge ${center.defaultBranch} with origin/${center.defaultBranch}. Repair the edge checkout and retry.`,
    );
  if (localOnly !== "0")
    return new FleetEdgeGitPreflightError(
      "edge_default_branch_diverged",
      `Cannot start ${operation}: the edge default branch ${center.defaultBranch} has ${localOnly} commit${localOnly === "1" ? "" : "s"} not present in origin/${center.defaultBranch}. Reconcile the local branch explicitly, then retry.`,
    );
  // CH2 admits a behind branch only when the root checkout is clean. New task worktrees use the published base.
  if (
    local.defaultBranchCommit !== remoteHead &&
    (await gitText(input.rootDir, ["status", "--porcelain", "--untracked-files=normal"]))
  )
    return new FleetEdgeGitPreflightError(
      "edge_root_checkout_dirty",
      `Cannot start ${operation}: the edge root checkout at ${input.rootDir} has uncommitted changes. Make the checkout clean, then retry.`,
    );
  return null;
}

export async function assertFleetEdgeRepositoryGit(input: FleetEdgeGitPreflightInput): Promise<void> {
  const failure = await fleetEdgeRepositoryGitFailure(input);
  if (failure) throw failure;
}

const WORKSPACE_PREFLIGHT_CACHE_MS = 60_000;

interface WorkspaceGitPreflightState {
  readonly stamp: string;
  readonly behindOrigin: boolean;
}

async function readWorkspaceGitPreflightState(workspaceRoot: string): Promise<WorkspaceGitPreflightState | null> {
  if (!lstatSync(workspaceRoot, { throwIfNoEntry: false })?.isDirectory()) return null;
  if (lstatSync(path.join(workspaceRoot, ".git"), { throwIfNoEntry: false }) === undefined)
    return { stamp: "no-git", behindOrigin: false };
  const [fetchUrls, pushUrls, remoteHeadRef, checkedOutRef, headCommit] = await Promise.all([
    gitText(workspaceRoot, ["remote", "get-url", "--all", "origin"], true),
    gitText(workspaceRoot, ["remote", "get-url", "--push", "--all", "origin"], true),
    gitText(workspaceRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], true),
    gitText(workspaceRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], true),
    gitText(workspaceRoot, ["rev-parse", "--verify", "HEAD^{commit}"], true),
  ]);
  if (fetchUrls === null || pushUrls === null) return null;
  const defaultBranch = branchName(remoteHeadRef) ?? branchName(checkedOutRef);
  if (!defaultBranch) return null;
  const [localDefaultCommit, originDefaultCommit] = await Promise.all([
    gitText(workspaceRoot, ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`], true),
    gitText(workspaceRoot, ["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`], true),
  ]);
  const effectiveLocalDefault = localDefaultCommit ?? originDefaultCommit;
  if (!effectiveLocalDefault) return null;
  const behindOrigin = originDefaultCommit === null || effectiveLocalDefault !== originDefaultCommit;
  const stamp = [
    fetchUrls,
    pushUrls,
    remoteHeadRef ?? "",
    checkedOutRef ?? "",
    headCommit ?? "",
    defaultBranch,
    localDefaultCommit ?? "",
    originDefaultCommit ?? "",
  ].join("\0");
  return { stamp, behindOrigin };
}

/**
 * Short-TTL single-flight cache for verified edge workspace git preflight checks.
 * Keyed by `(repoId, workspaceRoot, endpoint)` plus Git's resolved effective fetch/push URLs
 * and branch/HEAD commits so config includes, remote changes, or branch mutations invalidate
 * immediately; behind root checkouts re-verify working-tree cleanliness before serving a hit,
 * mid-flight state drift is never cached, and errors are never cached.
 */
export function createFleetWorkspacePreflightCache(
  options: {
    readonly ttlMs?: number;
    readonly nowMs?: () => number;
    readonly isClosed?: () => boolean;
  } = {},
): {
  readonly check: (
    target: { readonly repoId: string; readonly workspaceRoot: string; readonly endpoint: string },
    verify: () => Promise<void>,
  ) => Promise<void>;
  readonly clear: () => void;
} {
  const ttlMs = options.ttlMs ?? WORKSPACE_PREFLIGHT_CACHE_MS,
    nowMs = options.nowMs ?? Date.now,
    isClosed = options.isClosed ?? (() => false);
  let verified: { readonly key: string; readonly atMs: number; readonly checkDirtyOnHit: boolean } | null = null,
    inFlight: readonly { readonly key: string; readonly pending: Promise<void> }[] = [];
  const readCacheState = async (target: {
    readonly repoId: string;
    readonly workspaceRoot: string;
    readonly endpoint: string;
  }): Promise<{ readonly key: string; readonly behindOrigin: boolean } | null> => {
    const state = await readWorkspaceGitPreflightState(target.workspaceRoot);
    return state === null
      ? null
      : {
          key: `${target.repoId}\0${target.workspaceRoot}\0${target.endpoint}\0${state.stamp}`,
          behindOrigin: state.behindOrigin,
        };
  };
  return {
    check: async (target, verify) => {
      const preState = await readCacheState(target),
        preKey = preState?.key ?? null;
      if (preKey !== null && verified?.key === preKey && nowMs() - verified.atMs < ttlMs) {
        if (
          !verified.checkDirtyOnHit ||
          (await gitText(target.workspaceRoot, ["status", "--porcelain", "--untracked-files=normal"], true)) === ""
        )
          return;
        verified = null;
      }
      if (preKey !== null) {
        const existing = inFlight.find((entry) => entry.key === preKey);
        if (existing) return existing.pending;
      }
      const pending = (async () => {
        try {
          await verify();
          const postState = await readCacheState(target);
          if (preKey !== null && postState !== null && postState.key === preKey && !isClosed())
            verified = { key: postState.key, atMs: nowMs(), checkDirtyOnHit: postState.behindOrigin };
          else if (verified?.key === preKey) verified = null;
        } catch (error) {
          verified = null;
          throw error;
        }
      })();
      if (preKey !== null) {
        const entry = { key: preKey, pending };
        inFlight = [...inFlight, entry];
        const release = () => {
          inFlight = inFlight.filter((item) => item !== entry);
        };
        void pending.then(release, release);
      }
      return pending;
    },
    clear: () => {
      verified = null;
      inFlight = [];
    },
  };
}
