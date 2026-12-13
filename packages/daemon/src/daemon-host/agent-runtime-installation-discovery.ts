import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import { accessSync, constants, realpathSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { consumeKnownError } from "@harness-anything/kernel";
import { cmdShellInvocation } from "@harness-anything/storage/cmd-command-line";
import type { RuntimeInstallationWitness, RuntimeInstanceKind } from "./agent-runtime-instance-types.ts";
import { runProcessExitAsync, runProcessTextAsync, type ProcessExitResult, type ProcessInput } from "./process-port.ts";
import {
  runtimeKindForId,
  runtimeKinds,
  type RuntimeProviderDeclaration,
} from "../runtime-engine/runtime-inventory.ts";
import { runtimeVersionGate } from "./runtime-version.ts";

export const RUNTIME_DISCOVERY_BURST_CACHE_MS = 5_000;

export interface RuntimeDiscoveryResult {
  readonly witnessed: readonly RuntimeInstallationWitness[];
  readonly complete: boolean;
}

export function createRuntimeDiscoveryRefresher(input: {
  readonly discover: () =>
    | Promise<readonly RuntimeInstallationWitness[] | RuntimeDiscoveryResult>
    | readonly RuntimeInstallationWitness[]
    | RuntimeDiscoveryResult;
  readonly burstCacheMs: number;
  readonly candidateStamp?: () => string;
  readonly nowMs?: () => number;
}): {
  readonly current: () => readonly RuntimeInstallationWitness[];
  readonly inFlight: () => Promise<readonly RuntimeInstallationWitness[]> | null;
  readonly refresh: () => Promise<readonly RuntimeInstallationWitness[]>;
} {
  const nowMs = input.nowMs ?? Date.now;
  let discoveredInstallations: readonly RuntimeInstallationWitness[] = [],
    discoveredAtMs: number | null = null,
    discoveredStamp: string | null = null,
    discoveryInFlight: {
      readonly stamp: string;
      readonly pending: Promise<readonly RuntimeInstallationWitness[]>;
    } | null = null;
  return {
    current: () => discoveredInstallations,
    inFlight: () => discoveryInFlight?.pending ?? null,
    refresh: (): Promise<readonly RuntimeInstallationWitness[]> => {
      const preStamp = input.candidateStamp ? input.candidateStamp() : "";
      if (discoveryInFlight && discoveryInFlight.stamp === preStamp) return discoveryInFlight.pending;
      if (
        input.burstCacheMs > 0 &&
        discoveredAtMs !== null &&
        discoveredInstallations.length > 0 &&
        discoveredStamp === preStamp &&
        nowMs() - discoveredAtMs < input.burstCacheMs
      )
        return Promise.resolve(discoveredInstallations);
      const active = Promise.resolve(input.discover()).then(
        (outcome) => {
          const normalized: RuntimeDiscoveryResult = Array.isArray(outcome)
            ? { witnessed: outcome, complete: outcome.length > 0 }
            : (outcome as RuntimeDiscoveryResult);
          discoveredInstallations = normalized.witnessed;
          const postStamp = input.candidateStamp ? input.candidateStamp() : "";
          if (normalized.complete && normalized.witnessed.length > 0 && postStamp === preStamp) {
            discoveredAtMs = nowMs();
            discoveredStamp = postStamp;
          } else {
            discoveredAtMs = null;
            discoveredStamp = null;
          }
          return normalized.witnessed;
        },
        (error) => {
          discoveredAtMs = null;
          discoveredStamp = null;
          throw error;
        },
      );
      const entry = { stamp: preStamp, pending: active };
      discoveryInFlight = entry;
      const clear = () => {
        if (discoveryInFlight === entry) discoveryInFlight = null;
      };
      void active.then(clear, clear);
      return active;
    },
  };
}

function runtimeCandidateEntryPaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): readonly {
  readonly kindId: RuntimeInstanceKind;
  readonly executableEntryPath: string;
  readonly key: string;
}[] {
  // Windows resolves commands through PATHEXT. An extensionless file is not
  // directly launchable by Node, so only inspect executable suffixes here;
  // test and real installations expose the command through a .cmd/.exe entry.
  const suffixes = platform === "win32" ? [".cmd", ".exe"] : [""],
    directories = (lookupEnvValue(env, "PATH", platform) ?? "").split(path.delimiter).filter(Boolean),
    result: { readonly kindId: RuntimeInstanceKind; readonly executableEntryPath: string; readonly key: string }[] = [];
  for (const { kindId, executable } of runtimeKinds) {
    const declaration: RuntimeProviderDeclaration["executable"] = executable,
      entries = [
        ...directories.flatMap((directory) =>
          suffixes.map((suffix) => path.resolve(directory, `${executable.command}${suffix}`)),
        ),
        ...(declaration.bundledEntries?.[platform] ?? []).flatMap((entry) => {
          if (!entry.startsWith("~/")) return [entry];
          const home = platform === "win32" ? (env.USERPROFILE ?? env.HOME) : env.HOME;
          return home ? [path.join(home, entry.slice(2))] : [];
        }),
      ];
    for (const executableEntryPath of entries)
      result.push({ kindId, executableEntryPath, key: `${kindId}\0${executableEntryPath}` });
  }
  return result;
}

const ignorableCandidateStatErrorCodes = new Set([
  "EACCES",
  "EINVAL",
  "ELOOP",
  "ENAMETOOLONG",
  "ENOENT",
  "ENOTDIR",
  "ENXIO",
  "EPERM",
]);

function readCandidateExecutableStat(
  executableEntryPath: string,
): { readonly ok: true; readonly info: Stats | undefined } | { readonly ok: false } {
  try {
    return { ok: true, info: statSync(executableEntryPath, { throwIfNoEntry: false }) };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (typeof code === "string" && ignorableCandidateStatErrorCodes.has(code)) return { ok: false };
    throw error;
  }
}

export function runtimeInstallationCandidateStamp(
  input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): string {
  const env = input.env ?? process.env,
    platform = input.platform ?? process.platform,
    rows: string[] = [];
  for (const { executableEntryPath, key } of runtimeCandidateEntryPaths(env, platform)) {
    const entry = readCandidateExecutableStat(executableEntryPath);
    if (!entry.ok || !entry.info?.isFile() || (platform !== "win32" && (entry.info.mode & 0o111) === 0)) continue;
    rows.push(`${key}\0${entry.info.dev}\0${entry.info.ino}\0${entry.info.size}\0${entry.info.mtimeMs}`);
  }
  return rows.sort((left, right) => left.localeCompare(right)).join("\n");
}

export async function discoverRuntimeInstallations(
  input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: () => string;
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly onOutcome?: (outcome: { readonly complete: boolean }) => void;
  } = {},
): Promise<readonly RuntimeInstallationWitness[]> {
  if (input.signal?.aborted) {
    input.onOutcome?.({ complete: false });
    return [];
  }
  const env = input.env ?? process.env,
    platform = input.platform ?? process.platform,
    observedAt = (input.now ?? (() => new Date().toISOString()))(),
    seen = new Set<string>(),
    candidates: {
      readonly kindId: RuntimeInstanceKind;
      readonly executableEntryPath: string;
      readonly executablePath: string;
      readonly key: string;
    }[] = [];
  for (const { kindId, executableEntryPath, key } of runtimeCandidateEntryPaths(env, platform)) {
    try {
      accessSync(executableEntryPath, constants.X_OK);
      const executablePath = realpathSync.native(executableEntryPath),
        targetKey = `${kindId}\0${executablePath}`;
      // PATH wins when a bundle and a command entry resolve to the same executable.
      // Identity still uses the entry path so upgrades behind it keep the same ID.
      if (seen.has(targetKey)) continue;
      seen.add(targetKey);
      candidates.push({ kindId, executableEntryPath, executablePath, key });
    } catch (error) {
      consumeKnownError(error);
    }
  }
  const discovered = await mapConcurrent(
      candidates,
      6,
      async ({ kindId, executableEntryPath, executablePath, key }) => {
        if (input.signal?.aborted) return null;
        try {
          const versionTimeout = AbortSignal.timeout(5_000),
            version = await runExecutable(platform, executablePath, ["--version"], {
              env: versionProbeEnvironment(env, platform),
              timeoutMs: 5_000,
              captureOutput: true,
              signal: input.signal ? AbortSignal.any([input.signal, versionTimeout]) : versionTimeout,
            });
          if (!version || input.signal?.aborted) return null;
          const installationId = `${kindId}_${nonCryptoHex(key, 24)}`,
            // A build below the kind's floor cannot honor the launch contract, so its model
            // catalog is not advertised: offering models that build would reject invites the
            // configuration this gate exists to refuse. The witness itself stays, so the
            // operator still sees which build is installed and why it is refused.
            catalog =
              runtimeVersionGate(kindId, version) === null && kindId !== "agy"
                ? await discoverRuntimeModelCatalog({ platform, executablePath, kindId, env, signal: input.signal })
                : null;
          return {
            installationId,
            kindId,
            executableEntryPath,
            executablePath,
            version,
            observedAt,
            ...(catalog ?? {}),
          } satisfies RuntimeInstallationWitness;
        } catch (error) {
          consumeKnownError(error);
          return null;
        }
      },
    ),
    result = discovered
      .filter((entry): entry is Exclude<(typeof discovered)[number], null> => entry !== null)
      .sort((a, b) => a.installationId.localeCompare(b.installationId));
  input.onOutcome?.({
    complete: !input.signal?.aborted && result.length > 0 && result.length === candidates.length,
  });
  return result;
}

export function discoverRuntimeModelCatalog(input: {
  readonly platform: NodeJS.Platform;
  readonly executablePath: string;
  readonly kindId: RuntimeInstanceKind;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly models: readonly string[];
  readonly defaultModel: string;
  readonly searchCapableModels?: readonly string[];
} | null> {
  const declaration = runtimeKindForId(input.kindId);
  if (declaration.executable.modelProbe === null) return Promise.resolve(null);
  const timeoutMs = declaration.auth.subscriptionProbeTimeoutMs;
  return runExecutable(input.platform, input.executablePath, declaration.executable.modelProbe, {
    env: input.env,
    timeoutMs,
    captureOutput: true,
    signal: input.signal ?? AbortSignal.timeout(timeoutMs),
  })
    .then((output) => {
      const models = [...parseRuntimeModelCatalogOutput(input.kindId, output)],
        searchCapableModels =
          declaration.executable.modelProbeFormat === "json-models" ? modelSearchCapableModels(output) : [],
        capable = [...new Set(searchCapableModels)].filter((model) => models.includes(model));
      return models[0]
        ? {
            models,
            defaultModel: models[0],
            ...(capable.length > 0 ? { searchCapableModels: capable } : {}),
          }
        : null;
    })
    .catch(() => null);
}

type ModelProbeFormat = RuntimeProviderDeclaration["executable"]["modelProbeFormat"];

// Each CLI model-listing shape gets exactly one named parser; a new provider
// shape is a function here plus one catalog line, never a new code path.
const modelProbeParsers: Record<ModelProbeFormat, (output: string) => readonly string[]> = {
  "json-models": (output) => {
    const decoded = JSON.parse(output) as {
      readonly models?: readonly {
        readonly slug?: unknown;
        readonly id?: unknown;
      }[];
    };
    return (decoded.models ?? [])
      .map((model) => (typeof model.slug === "string" ? model.slug : typeof model.id === "string" ? model.id : ""))
      .filter(Boolean);
  },
  // devin `models list --format json` (3000.10.27, F-069741D0):
  // {families:[{slug,aliases,variants:[{model_uid}]}]} — the family slug is the
  // launch-level model token, so the catalog flattens families, not variants.
  "json-families": (output) => {
    const decoded = JSON.parse(output) as {
      readonly families?: readonly { readonly slug?: unknown }[];
    };
    return (decoded.families ?? [])
      .map((family) => family.slug)
      .filter((slug): slug is string => typeof slug === "string" && slug !== "");
  },
  "tabular-models": (output) =>
    output
      .split(/\r?\n/u)
      .map((line) => (line.includes("\t") ? line.split("\t", 1)[0]!.trim() : ""))
      .filter((model) => /^[A-Za-z0-9][A-Za-z0-9._-]+$/u.test(model)),
  "aliases-from-help": (output) =>
    ["fable", "sonnet", "opus"].filter((alias) => output.includes(`'${alias}'`) || output.includes(`"${alias}"`)),
  "pi-models": (output) =>
    output.split(/\r?\n/u).flatMap((line) => {
      const match = /^\s*google-ai-ultra\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s+/u.exec(line);
      return match ? [match[1]!] : [];
    }),
};

export function parseRuntimeModelCatalogOutput(kindId: RuntimeInstanceKind, output: string): readonly string[] {
  const declaration = runtimeKindForId(kindId);
  return declaration.executable.modelProbe === null
    ? []
    : [...new Set(modelProbeParsers[declaration.executable.modelProbeFormat](output))];
}

/** Codex's bundled catalog marks models that expose the native hosted search tool. Other
 *  json-model providers do not publish this field and yield an empty (unknown) subset. */
function modelSearchCapableModels(output: string): string[] {
  const decoded = JSON.parse(output) as {
    readonly models?: readonly {
      readonly slug?: unknown;
      readonly id?: unknown;
      readonly supports_search_tool?: unknown;
    }[];
  };
  return (decoded.models ?? [])
    .filter((model) => model.supports_search_tool === true)
    .map((model) => (typeof model.slug === "string" ? model.slug : typeof model.id === "string" ? model.id : ""))
    .filter(Boolean);
}

function lookupEnvValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform !== "win32") return undefined;
  const lower = key.toLowerCase();
  for (const [name, value] of Object.entries(env))
    if (name.toLowerCase() === lower && value !== undefined) return value;
  return undefined;
}

export function versionProbeEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    PATH: lookupEnvValue(env, "PATH", platform) ?? "",
    LANG: "C",
    LC_ALL: "C",
  };
  if (platform === "win32")
    for (const key of ["SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "TEMP", "TMP"]) {
      const value = lookupEnvValue(env, key, platform);
      if (value) result[key] = value;
    }
  return result;
}

// Executes a witnessed runtime executable across platforms without `shell: true`:
// native executables spawn argv-direct, while Windows command shims (.cmd/.bat)
// run through an explicit cmd.exe argv with a fully controlled command line.
export async function runExecutable(
  platform: NodeJS.Platform,
  executablePath: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly captureOutput: boolean;
    readonly input?: ProcessInput;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
  },
): Promise<string> {
  const invocation = executableInvocation(platform, executablePath, args, options.env),
    { command, argv, windowsVerbatimArguments } = invocation;
  const stdout = await runProcessTextAsync(
    command,
    argv,
    options.cwd,
    options.env,
    options.input,
    options.signal ?? AbortSignal.timeout(options.timeoutMs),
    {
      timeoutMs: options.timeoutMs,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    },
  );
  return options.captureOutput ? stdout.trim() : "";
}

export function runExecutableResult(
  platform: NodeJS.Platform,
  executablePath: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly cwd?: string;
    readonly input?: string;
    readonly signal?: AbortSignal;
  },
): Promise<ProcessExitResult> {
  const invocation = executableInvocation(platform, executablePath, args, options.env),
    { command, argv, windowsVerbatimArguments } = invocation;
  return runProcessExitAsync(
    command,
    argv,
    options.cwd,
    options.env,
    options.input,
    options.signal ?? AbortSignal.timeout(options.timeoutMs),
    {
      timeoutMs: options.timeoutMs,
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    },
  );
}

async function mapConcurrent<T, R>(values: readonly T[], limit: number, map: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        results[index] = await map(values[index]!);
      }
    }),
  );
  return results;
}

function executableInvocation(
  platform: NodeJS.Platform,
  executablePath: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): { readonly command: string; readonly argv: readonly string[]; readonly windowsVerbatimArguments: boolean } {
  const shim = (platform === "win32" || process.platform === "win32") && /\.(?:cmd|bat)$/iu.test(executablePath);
  if (!shim) return { command: executablePath, argv: [...args], windowsVerbatimArguments: false };
  // cmd.exe turns a missing .cmd/.bat file into exit code 1 rather than ENOENT, which would
  // misclassify a missing executable as an authentication rejection. Fail with ENOENT up front.
  if (process.platform === "win32") accessSync(executablePath, constants.F_OK);
  const comSpec =
      lookupEnvValue(environment, "ComSpec", "win32") ??
      (process.platform === "win32" ? lookupEnvValue(process.env, "ComSpec", "win32") : undefined),
    invocation = cmdShellInvocation(executablePath, args, comSpec ? { ...environment, ComSpec: comSpec } : environment);
  return {
    command: invocation.command,
    argv: invocation.args,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  };
}
