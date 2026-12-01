import { existsSync } from "node:fs";
import path from "node:path";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { HostingCredentialRefs } from "./agent-runtime-instance-types.ts";
import { hostingCredentialReference } from "./runtime-hosting-credentials.ts";
import type { HostingProviderKind } from "./hosting-provider.ts";
import { runProcessExitAsync } from "./process-port.ts";
import { registerSecretValue } from "../runtime-engine/secret-scrub.ts";

/**
 * The one launch-time injection point for the operator's GitHub credential. Runtime children that
 * preserve credential-shaped environment names, under enforced isolation or the operator
 * environment, receive the same pair:
 *
 *   GH_TOKEN                    the operator's own token, read once per launch
 *   GIT_CONFIG_*                github.com's credential helper is `gh auth git-credential`
 *
 * `gh` prefers `GH_TOKEN` over stored credentials and answers it without reading the macOS
 * keychain, so the isolated HOME no longer needs its own `gh auth login` and the dialog that an
 * instance home without a keychain preference used to trigger never opens. The empty helper
 * assignment before the gh one is what clears a helper the child would otherwise resolve from its
 * own `.gitconfig` (the system `osxkeychain`, or a stale per-instance `gh` path); git treats an
 * empty value as "reset this helper list, then continue with the next value".
 *
 * GitLab is deliberately not part of this contract: `ha task push` keeps using the daemon-held
 * hosting credential, and only `github.com` is redirected here.
 */

/**
 * One sentence a dispatch receipt carries when the operator's GitHub login is unavailable. The
 * launch still happens: a worker that cannot publish is worse than one that reports why.
 */
export const githubCredentialUnavailableNotice =
  "The operator's GitHub credential is unavailable (gh is not signed in on this machine), so this worker cannot push, open a pull request, or read CI logs; the dispatch itself continues.";

const githubHost = "github.com",
  credentialHelperKey = `credential.https://${githubHost}.helper`,
  credentialHelperCommand = "!gh auth git-credential",
  tokenProbeTimeoutMs = daemonRuntimePolicy.defaultValue.runtime.githubCredentialProbeTimeoutMs;

/** The receipt notice for a launch that had no operator login; undefined when the token was applied. */
export type GithubCredentialNotice = string | undefined;

/**
 * Reads the operator's GitHub token once per launch, from the operator environment (the daemon's
 * own HOME), never from an isolated instance home. An inherited `GH_TOKEN`/`GITHUB_TOKEN` is used
 * as-is; otherwise `gh auth token` answers from the operator's own login.
 *
 * Both absences are ordinary answers here rather than exceptions: no `gh` on the operator PATH and
 * a signed-out `gh` both return null, and the caller turns that into a dispatch receipt notice.
 * Only a `gh` that exists but cannot be executed at all still throws — a real machine fault, not
 * the "operator never logged in" case this contract reports. The token only ever travels into the
 * child's environment: no file, log, event, or prompt receives it.
 */
export async function resolveOperatorGithubToken(
  operatorEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exitCommand: typeof runProcessExitAsync = runProcessExitAsync,
): Promise<string | null> {
  const inherited = usableToken(operatorEnvironment.GH_TOKEN ?? operatorEnvironment.GITHUB_TOKEN);
  if (inherited) return inherited;
  const executable = executableOnPath(operatorEnvironment.PATH ?? "", "gh", platform);
  if (executable === null) return null;
  const [outcome] = await Promise.allSettled([
    exitCommand(
      executable,
      ["auth", "token", "--hostname", githubHost],
      undefined,
      operatorEnvironment,
      undefined,
      undefined,
      { timeoutMs: tokenProbeTimeoutMs },
    ),
  ]);
  if (outcome.status === "rejected") {
    // A timed-out or signal-killed `gh auth token` probe leaves the operator's GitHub token
    // unavailable rather than aborting runtime launch; the caller emits the unavailability notice.
    const failure =
      typeof outcome.reason === "object" && outcome.reason !== null
        ? (outcome.reason as { readonly code?: unknown; readonly killed?: unknown; readonly signal?: unknown })
        : null;
    if (
      failure &&
      (failure.killed === true || failure.signal != null || failure.code === "ETIMEDOUT" || failure.code === "ENOENT")
    )
      return null;
    throw outcome.reason;
  }
  return outcome.value.exitCode === 0 ? usableToken(outcome.value.stdout) : null;
}

// The operator PATH decides which gh the daemon would run, so the same PATH decides whether the
// probe is worth spawning. Windows resolves through PATHEXT; POSIX names the command directly.
export function executableOnPath(searchPath: string, command: string, platform: NodeJS.Platform): string | null {
  const suffixes = platform === "win32" ? [".exe", ".cmd"] : [""];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean))
    for (const suffix of suffixes) {
      const candidate = path.resolve(directory, `${command}${suffix}`);
      if (existsSync(candidate)) return candidate;
    }
  return null;
}

/**
 * The single injection point: applies the token and the github.com helper to the launch
 * environment in place and returns the notice a receipt carries (undefined when applied).
 * Existing `GIT_CONFIG_*` entries are preserved — the two new entries follow the contiguous
 * prefix git already reads, so an operator-supplied setting keeps its place.
 */
export function applyGithubLaunchCredential(
  environment: NodeJS.ProcessEnv,
  token: string | null,
): GithubCredentialNotice {
  if (token === null) return githubCredentialUnavailableNotice;
  registerSecretValue(token);
  const count = gitConfigEntryCount(environment);
  environment.GH_TOKEN = token;
  environment.GIT_CONFIG_COUNT = String(count + 2);
  environment[`GIT_CONFIG_KEY_${count}`] = credentialHelperKey;
  environment[`GIT_CONFIG_VALUE_${count}`] = "";
  environment[`GIT_CONFIG_KEY_${count + 1}`] = credentialHelperKey;
  environment[`GIT_CONFIG_VALUE_${count + 1}`] = credentialHelperCommand;
  return undefined;
}

/**
 * One row the publication port can see. A public instance summary only carries
 * `hostingCredentialState`; a host-side config carries the per-repository refs.
 * The opaque reference stays inside `prepareInstanceEnvironment`.
 */
export interface PublicationCredentialInstance {
  readonly instanceId: string;
  readonly enabled: boolean;
  readonly hostingCredentialRefsByRepo?: Readonly<Record<string, HostingCredentialRefs>>;
  readonly hostingCredentialState?: "configured";
}

/**
 * The only credential port for task publication.
 *
 * A worker identity is the dispatching runtime instance. An owner identity (no
 * instance) is a repository hosting credential bound on this daemon, then the
 * operator login of this daemon process. Callers do not read `process.env`;
 * the operator login is resolved here, on the daemon, never from the caller's machine.
 */
export async function resolvePublicationGitEnvironment(input: {
  readonly provider: HostingProviderKind;
  readonly repoId: string;
  /** Set for the worker bound to an execution. Absent for the repository owner. */
  readonly instanceId?: string;
  readonly instances?: readonly PublicationCredentialInstance[];
  readonly prepareInstanceEnvironment?: (
    instanceId: string,
    provider: HostingProviderKind,
    repoId: string,
  ) => Promise<NodeJS.ProcessEnv | null>;
  /**
   * Operator environment of this daemon. Omitted callers use the daemon process
   * environment. Tests pass a closed environment so a machine login cannot leak in.
   */
  readonly operatorEnvironment?: NodeJS.ProcessEnv;
  readonly resolveOperatorToken?: (environment: NodeJS.ProcessEnv) => Promise<string | null>;
}): Promise<NodeJS.ProcessEnv | null> {
  if (typeof input.instanceId === "string")
    return (await input.prepareInstanceEnvironment?.(input.instanceId, input.provider, input.repoId)) ?? null;
  for (const row of publicationCredentialInstances(input.instances ?? [], input.provider, input.repoId)) {
    const env = await input.prepareInstanceEnvironment?.(row.instanceId, input.provider, input.repoId);
    if (env) return env;
  }
  if (input.provider !== "github") return null;
  const operatorEnvironment = input.operatorEnvironment ?? process.env,
    token = await (input.resolveOperatorToken ?? resolveOperatorGithubToken)(operatorEnvironment);
  if (!token) return null;
  registerSecretValue(token);
  return {
    GH_TOKEN: token,
    HARNESS_GITHUB_TOKEN: token,
    GIT_ASKPASS_REQUIRE: "force",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function publicationCredentialInstances(
  instances: readonly PublicationCredentialInstance[],
  provider: HostingProviderKind,
  repoId: string,
): readonly PublicationCredentialInstance[] {
  return instances
    .filter((row) => row.enabled && publicationInstanceBinds(row, provider, repoId))
    .sort((left, right) => (left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0));
}

/** Reads the token the publication port already resolved. It never consults `process.env`. */
export function publicationHostingToken(
  env: NodeJS.ProcessEnv | undefined,
  provider: HostingProviderKind,
): string | null {
  return usableToken(provider === "github" ? (env?.GH_TOKEN ?? env?.GITHUB_TOKEN) : env?.GITLAB_TOKEN);
}

function publicationInstanceBinds(
  row: PublicationCredentialInstance,
  provider: HostingProviderKind,
  repoId: string,
): boolean {
  if (row.hostingCredentialRefsByRepo !== undefined)
    return hostingCredentialReference(row, provider, repoId) !== undefined;
  return row.hostingCredentialState === "configured";
}

function usableToken(value: string | undefined): string | null {
  const token = value?.trim() ?? "";
  return token.length > 0 && !/\s/u.test(token) ? token : null;
}

// Counts the entries git will actually read. A declared `GIT_CONFIG_COUNT` whose key or value is
// missing makes git reject the whole environment, so only the contiguous prefix is kept and a
// malformed count contributes nothing.
function gitConfigEntryCount(environment: NodeJS.ProcessEnv): number {
  const declared = Number.parseInt(environment.GIT_CONFIG_COUNT ?? "", 10);
  if (!Number.isInteger(declared) || declared <= 0) return 0;
  let contiguous = 0;
  while (
    contiguous < declared &&
    environment[`GIT_CONFIG_KEY_${contiguous}`] !== undefined &&
    environment[`GIT_CONFIG_VALUE_${contiguous}`] !== undefined
  )
    contiguous += 1;
  return contiguous;
}
