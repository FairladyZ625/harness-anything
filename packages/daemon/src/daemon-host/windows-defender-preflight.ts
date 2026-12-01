import { cliOperationalPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import os from "node:os";
import path from "node:path";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import { runProcessExitAsync } from "./process-port.ts";
import type { DoctorCheck } from "./repo-cell-doctor.ts";

export const WINDOWS_DEFENDER_PREFLIGHT_SCHEMA = "windows-defender-preflight/v1" as const;

export type WindowsDefenderPreflightStatus = OperationalStatus.WindowsDefenderPreflightStatus;

export interface WindowsDefenderProbeTarget {
  readonly label: string;
  readonly path: string;
}

export interface WindowsDefenderPathStatus {
  readonly labels: readonly string[];
  readonly path: string;
  readonly normalizedPath: string;
  readonly drive: string | null;
  readonly filesystem: string | null;
  readonly isReFs: boolean;
  readonly covered: boolean | null;
}

export interface WindowsDefenderRawProbeOutput {
  readonly isAdmin: boolean | null;
  readonly realTimeProtectionEnabled: boolean | null;
  readonly exclusions: readonly string[];
  readonly exclusionError: string | null;
  readonly drives: Readonly<Record<string, string | null>>;
}

export interface WindowsDefenderProbeRunnerResult {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
}

export type WindowsDefenderProbeRunner = (input: {
  readonly drives: readonly string[];
  readonly timeoutMs: number;
}) => Promise<WindowsDefenderProbeRunnerResult>;

export interface WindowsDefenderProbeOptions {
  readonly userRoot?: string;
  readonly repoRoot?: string;
  readonly tmpDir?: string;
  readonly additionalPaths?: readonly WindowsDefenderProbeTarget[];
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly runProbe?: WindowsDefenderProbeRunner;
}

export interface WindowsDefenderPreflightResult {
  readonly schema: typeof WINDOWS_DEFENDER_PREFLIGHT_SCHEMA;
  readonly platform: NodeJS.Platform;
  readonly skipped: boolean;
  readonly status: WindowsDefenderPreflightStatus;
  readonly isAdmin: boolean | null;
  readonly realTimeProtectionEnabled: boolean | null;
  readonly paths: readonly WindowsDefenderPathStatus[];
  readonly missingPaths: readonly string[];
  readonly remediationCommand: string | null;
  readonly probeError: string | null;
  readonly summary: string;
}

/** Normalize a Windows path for case-insensitive, separator-agnostic prefix comparison. */
export function normalizeWindowsPathForExclusion(rawPath: string): string {
  const trimmed = rawPath
    .trim()
    .replace(/^"(.*)"$/u, "$1")
    .replace(/^'(.*)'$/u, "$1");
  if (!trimmed) return "";
  const backslash = trimmed.replaceAll("/", "\\");
  const isUnc = backslash.startsWith("\\\\");
  const collapsed = isUnc ? `\\\\${backslash.slice(2).replace(/\\+/gu, "\\")}` : backslash.replace(/\\+/gu, "\\");
  const resolved = /^[A-Za-z]:(?:\\|$)/u.test(collapsed) || isUnc ? path.win32.normalize(collapsed) : collapsed;
  if (/^[A-Za-z]:\\$/u.test(resolved)) return resolved.toLowerCase();
  return resolved.replace(/\\+$/u, "").toLowerCase();
}

/** Check whether an exclusion rule covers a target directory (exact or directory-boundary ancestor). */
export function isWindowsPathCoveredByExclusion(targetPath: string, exclusionPath: string): boolean {
  const target = normalizeWindowsPathForExclusion(targetPath);
  const exclusion = normalizeWindowsPathForExclusion(exclusionPath);
  return (
    target.length > 0 &&
    exclusion.length > 0 &&
    (target === exclusion || target.startsWith(exclusion.replace(/\\?$/u, "\\")))
  );
}

export function isWindowsPathCoveredByExclusions(targetPath: string, exclusions: readonly string[]): boolean {
  return exclusions.some((exclusion) => isWindowsPathCoveredByExclusion(targetPath, exclusion));
}

export function extractWindowsDriveLetter(rawPath: string): string | null {
  const normalized = rawPath.trim().replaceAll("/", "\\");
  const match = /^([A-Za-z]):(?:\\|$)/u.exec(normalized);
  return match ? match[1]!.toUpperCase() : null;
}

function powerShellSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildAddMpPreferenceCommand(paths: readonly string[]): string | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of paths) {
    const normalized = normalizeWindowsPathForExclusion(candidate);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(candidate.trim());
  }
  if (unique.length === 0) return null;
  return `Add-MpPreference -ExclusionPath ${unique.map(powerShellSingleQuoted).join(",")}`;
}

function resolveProbeTargetPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^[A-Za-z]:(?:[\\/]|$)/u.test(trimmed) || trimmed.startsWith("\\\\")) {
    return path.win32.resolve(trimmed.replaceAll("/", "\\"));
  }
  return path.resolve(trimmed);
}

function collectProbeTargets(options: WindowsDefenderProbeOptions): readonly {
  readonly labels: readonly string[];
  readonly path: string;
  readonly normalizedPath: string;
  readonly drive: string | null;
}[] {
  const env = options.env ?? process.env;
  const userRoot = options.userRoot ?? daemonUserRoot(env);
  const tmpDir = options.tmpDir ?? (env.HARNESS_TEMP_DIR?.trim() || os.tmpdir());
  const rawTargets: WindowsDefenderProbeTarget[] = [
    { label: "userRoot", path: userRoot },
    ...(options.repoRoot ? [{ label: "repoRoot", path: options.repoRoot }] : []),
    { label: "tmpDir", path: tmpDir },
    ...(options.additionalPaths ?? []),
  ];
  const deduped = new Map<
    string,
    { readonly labels: string[]; readonly path: string; readonly normalizedPath: string; readonly drive: string | null }
  >();
  for (const item of rawTargets) {
    if (!item.path.trim()) continue;
    const resolved = resolveProbeTargetPath(item.path);
    const normalized = normalizeWindowsPathForExclusion(resolved);
    if (!normalized) continue;
    const existing = deduped.get(normalized);
    if (existing) {
      if (!existing.labels.includes(item.label)) existing.labels.push(item.label);
      continue;
    }
    deduped.set(normalized, {
      labels: [item.label],
      path: resolved,
      normalizedPath: normalized,
      drive: extractWindowsDriveLetter(resolved),
    });
  }
  return [...deduped.values()];
}

function buildPowerShellProbeScript(drives: readonly string[]): string {
  const safeDrives = drives.filter((drive) => /^[A-Z]$/u.test(drive));
  const driveArray = safeDrives.length === 0 ? "@()" : `@(${safeDrives.map((drive) => `'${drive}'`).join(",")})`;
  return [
    "$ProgressPreference = 'SilentlyContinue';",
    "$ErrorActionPreference = 'Stop';",
    "$isAdmin = $false;",
    "try { $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch {};",
    "$rtp = $null;",
    "try { $rtp = (Get-MpComputerStatus).RealTimeProtectionEnabled } catch { $rtp = $null };",
    "$ex = @(); $exError = $null;",
    "try { $raw = (Get-MpPreference).ExclusionPath; if ($null -ne $raw) { $ex = @($raw) } } catch { $exError = $_.Exception.Message };",
    `$drives = ${driveArray} | ForEach-Object { $fs = $null; try { $fs = ([System.IO.DriveInfo]::new($_)).DriveFormat } catch { $fs = $null }; [PSCustomObject]@{ drive = $_; fs = $fs } };`,
    "[PSCustomObject]@{ isAdmin = $isAdmin; realTimeProtectionEnabled = $rtp; exclusions = $ex; exclusionError = $exError; drives = @($drives) } | ConvertTo-Json -Compress -Depth 4",
  ].join(" ");
}

async function runDefaultWindowsProbe(input: {
  readonly drives: readonly string[];
  readonly timeoutMs: number;
}): Promise<WindowsDefenderProbeRunnerResult> {
  const script = buildPowerShellProbeScript(input.drives);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    const result = await runProcessExitAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      undefined,
      undefined,
      undefined,
      undefined,
      { timeoutMs: input.timeoutMs },
    );
    return {
      ok: result.exitCode === 0,
      stdout: result.stdout,
      stderr: result.stderr,
      errorCode: result.exitCode === 0 ? null : `exit_${result.exitCode}`,
      errorMessage: result.exitCode === 0 ? null : result.stderr.trim() || `powershell exited with ${result.exitCode}`,
    };
  } catch (error) {
    const err = (typeof error === "object" && error !== null ? error : {}) as {
      readonly code?: unknown;
      readonly killed?: unknown;
      readonly signal?: unknown;
      readonly message?: unknown;
    };
    const timedOut = err.killed === true || err.signal !== undefined || err.code === "ETIMEDOUT";
    return {
      ok: false,
      timedOut,
      errorCode: typeof err.code === "string" ? err.code : timedOut ? "ETIMEDOUT" : "probe_error",
      errorMessage: typeof err.message === "string" && err.message ? err.message : `${error}`,
    };
  }
}

async function invokeProbeSafely(
  runProbe: WindowsDefenderProbeRunner,
  input: { readonly drives: readonly string[]; readonly timeoutMs: number },
): Promise<WindowsDefenderProbeRunnerResult> {
  try {
    return await runProbe(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : `${error}`;
    return {
      ok: false,
      errorCode: "probe_error",
      errorMessage: message,
    };
  }
}

function parseRawProbeOutputSafely(
  stdout: string,
):
  | { readonly ok: true; readonly output: WindowsDefenderRawProbeOutput }
  | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, output: parseRawProbeOutput(stdout) };
  } catch (error) {
    const message = error instanceof Error ? error.message : `${error}`;
    return { ok: false, error: message };
  }
}

function buildProbeFailedResult(input: {
  readonly platform: NodeJS.Platform;
  readonly targets: ReturnType<typeof collectProbeTargets>;
  readonly probeError: string;
  readonly summaryPrefix: string;
  readonly isAdmin?: boolean | null;
  readonly realTimeProtectionEnabled?: boolean | null;
  readonly drives?: Readonly<Record<string, string | null>>;
}): WindowsDefenderPreflightResult {
  const paths: WindowsDefenderPathStatus[] = input.targets.map((target) => {
    const filesystem = target.drive && input.drives ? (input.drives[target.drive] ?? null) : null;
    return {
      ...target,
      filesystem,
      isReFs: filesystem?.toUpperCase() === "REFS",
      covered: null,
    };
  });
  const remediationCommand = buildAddMpPreferenceCommand(paths.map((item) => item.path));
  return {
    schema: WINDOWS_DEFENDER_PREFLIGHT_SCHEMA,
    platform: input.platform,
    skipped: false,
    status: "probe_failed",
    isAdmin: input.isAdmin ?? null,
    realTimeProtectionEnabled: input.realTimeProtectionEnabled ?? null,
    paths,
    missingPaths: [],
    remediationCommand,
    probeError: input.probeError,
    summary: `${input.summaryPrefix}; verify exclusions for ${paths.map(formatTargetSummary).join(", ")}.`,
  };
}

function isNonAdminSentinel(value: string): boolean {
  return /(?:must be an administrator|access is denied|unauthorizedaccess|access denied)/iu.test(value);
}

function parseRawProbeOutput(stdout: string): WindowsDefenderRawProbeOutput {
  const trimmed = stdout.trim();
  const parsed = JSON.parse(trimmed) as Record<string, unknown>;
  const exclusionsRaw = parsed.exclusions;
  const exclusions = Array.isArray(exclusionsRaw)
    ? exclusionsRaw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : typeof exclusionsRaw === "string" && exclusionsRaw.trim().length > 0
      ? [exclusionsRaw]
      : [];
  const drives: Record<string, string | null> = {};
  if (Array.isArray(parsed.drives)) {
    for (const entry of parsed.drives) {
      if (typeof entry !== "object" || entry === null) continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.drive === "string" && /^[A-Za-z]$/u.test(row.drive)) {
        drives[row.drive.toUpperCase()] = typeof row.fs === "string" && row.fs.trim() ? row.fs.trim() : null;
      }
    }
  }
  return {
    isAdmin: typeof parsed.isAdmin === "boolean" ? parsed.isAdmin : null,
    realTimeProtectionEnabled:
      typeof parsed.realTimeProtectionEnabled === "boolean" ? parsed.realTimeProtectionEnabled : null,
    exclusions,
    exclusionError:
      typeof parsed.exclusionError === "string" && parsed.exclusionError.trim() ? parsed.exclusionError : null,
    drives,
  };
}

function formatFilesystemLabel(filesystem: string | null): string {
  if (!filesystem) return "unknown";
  return filesystem.toUpperCase() === "REFS" ? "ReFS / Dev Drive" : filesystem;
}

function formatTargetSummary(target: WindowsDefenderPathStatus): string {
  const label = target.labels.join("+");
  return `${label}=${target.path} [${formatFilesystemLabel(target.filesystem)}]`;
}

/**
 * Lightweight, read-only, non-blocking preflight probe for Windows Defender path exclusions and
 * volume filesystem types (`NTFS` vs `ReFS / Dev Drive`). Zero-cost skip on non-Windows hosts.
 */
export async function probeWindowsDefenderExclusions(
  options: WindowsDefenderProbeOptions = {},
): Promise<WindowsDefenderPreflightResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      schema: WINDOWS_DEFENDER_PREFLIGHT_SCHEMA,
      platform,
      skipped: true,
      status: "skipped",
      isAdmin: null,
      realTimeProtectionEnabled: null,
      paths: [],
      missingPaths: [],
      remediationCommand: null,
      probeError: null,
      summary: `Skipped Windows Defender exclusion probe on non-Windows platform (${platform}).`,
    };
  }

  const targets = collectProbeTargets(options);
  const drives = [...new Set(targets.map((target) => target.drive).filter((drive): drive is string => drive !== null))];
  const timeoutMs = options.timeoutMs ?? cliOperationalPolicy.defaultValue.probe.timeoutMs;
  const runProbe = options.runProbe ?? runDefaultWindowsProbe;

  const rawResult = await invokeProbeSafely(runProbe, { drives, timeoutMs });
  if (!rawResult.ok || !rawResult.stdout?.trim()) {
    const reason = rawResult.timedOut
      ? `timed out after ${timeoutMs}ms`
      : rawResult.errorMessage || rawResult.errorCode || "empty probe output";
    return buildProbeFailedResult({
      platform,
      targets,
      probeError: reason,
      summaryPrefix: `Windows Defender preflight probe degraded (${reason})`,
    });
  }

  const parsedResult = parseRawProbeOutputSafely(rawResult.stdout);
  if (!parsedResult.ok) {
    return buildProbeFailedResult({
      platform,
      targets,
      probeError: `invalid probe JSON: ${parsedResult.error}`,
      summaryPrefix: "Windows Defender preflight probe returned unreadable output",
    });
  }
  const parsed = parsedResult.output;

  const sentinelHit = parsed.exclusions.some(isNonAdminSentinel);
  const nonAdminErrorHit = parsed.exclusionError !== null && isNonAdminSentinel(parsed.exclusionError);
  const unverifiableNonAdmin =
    sentinelHit ||
    nonAdminErrorHit ||
    (parsed.isAdmin === false && (parsed.exclusionError !== null || parsed.exclusions.length === 0));

  if (unverifiableNonAdmin) {
    const paths: WindowsDefenderPathStatus[] = targets.map((target) => {
      const filesystem = target.drive ? (parsed.drives[target.drive] ?? null) : null;
      return {
        ...target,
        filesystem,
        isReFs: filesystem?.toUpperCase() === "REFS",
        covered: null,
      };
    });
    const remediationCommand = buildAddMpPreferenceCommand(paths.map((item) => item.path));
    const rtpText =
      parsed.realTimeProtectionEnabled === true
        ? "real-time protection is enabled"
        : parsed.realTimeProtectionEnabled === false
          ? "real-time protection is disabled"
          : "real-time protection status is unknown";
    return {
      schema: WINDOWS_DEFENDER_PREFLIGHT_SCHEMA,
      platform,
      skipped: false,
      status: "unverifiable_non_admin",
      isAdmin: parsed.isAdmin,
      realTimeProtectionEnabled: parsed.realTimeProtectionEnabled,
      paths,
      missingPaths: [],
      remediationCommand,
      probeError: parsed.exclusionError ?? (sentinelHit ? parsed.exclusions[0]! : null),
      summary:
        `Non-admin session cannot read Windows Defender ExclusionPath (${rtpText}); ` +
        `verify exclusions for ${paths.map(formatTargetSummary).join(", ")}.`,
    };
  }

  if (parsed.exclusionError !== null) {
    return buildProbeFailedResult({
      platform,
      targets,
      probeError: parsed.exclusionError,
      summaryPrefix: `Windows Defender exclusion query failed (${parsed.exclusionError})`,
      isAdmin: parsed.isAdmin,
      realTimeProtectionEnabled: parsed.realTimeProtectionEnabled,
      drives: parsed.drives,
    });
  }

  const paths: WindowsDefenderPathStatus[] = targets.map((target) => {
    const filesystem = target.drive ? (parsed.drives[target.drive] ?? null) : null;
    const covered = isWindowsPathCoveredByExclusions(target.path, parsed.exclusions);
    return {
      ...target,
      filesystem,
      isReFs: filesystem?.toUpperCase() === "REFS",
      covered,
    };
  });
  const missingTargets = paths.filter((target) => target.covered === false);
  const missingPaths = missingTargets.map((target) => target.path);
  const status: WindowsDefenderPreflightStatus = missingPaths.length === 0 ? "covered" : "missing";
  const remediationCommand = buildAddMpPreferenceCommand(missingPaths);
  const rtpText =
    parsed.realTimeProtectionEnabled === true
      ? "real-time protection is enabled"
      : parsed.realTimeProtectionEnabled === false
        ? "real-time protection is disabled"
        : "real-time protection status is unknown";

  return {
    schema: WINDOWS_DEFENDER_PREFLIGHT_SCHEMA,
    platform,
    skipped: false,
    status,
    isAdmin: parsed.isAdmin,
    realTimeProtectionEnabled: parsed.realTimeProtectionEnabled,
    paths,
    missingPaths,
    remediationCommand,
    probeError: null,
    summary:
      status === "covered"
        ? `Windows Defender exclusions cover all ${paths.length} critical path(s) (${paths.map(formatTargetSummary).join(", ")}; ${rtpText}).`
        : `Windows Defender exclusions are missing ${missingPaths.length} path(s) (${rtpText}): ${missingTargets.map(formatTargetSummary).join(", ")}.`,
  };
}

export function formatWindowsDefenderAdvisory(result: WindowsDefenderPreflightResult): string | null {
  if (result.skipped || result.status === "covered" || result.realTimeProtectionEnabled === false) return null;
  const commandSuffix = result.remediationCommand ? ` Run in an elevated PowerShell: ${result.remediationCommand}` : "";
  return `${result.summary}${commandSuffix}`;
}

export async function windowsDefenderDoctorCheck(options: WindowsDefenderProbeOptions = {}): Promise<DoctorCheck> {
  const id = "windows-defender-exclusion";
  const result = await probeWindowsDefenderExclusions(options);
  if (result.skipped) {
    return {
      id,
      status: "ok",
      count: 0,
      summary: result.summary,
      next: "Nothing to do.",
    };
  }
  if (result.status === "covered" || result.realTimeProtectionEnabled === false) {
    return {
      id,
      status: "ok",
      count: 0,
      summary: result.summary,
      next: "Nothing to do.",
    };
  }
  if (result.status === "missing") {
    return {
      id,
      status: "warn",
      count: result.missingPaths.length,
      summary: result.summary,
      next: result.remediationCommand
        ? `Run in an elevated (Administrator) PowerShell: ${result.remediationCommand}`
        : "Add the missing directories to Windows Defender exclusions.",
    };
  }
  if (result.status === "unverifiable_non_admin") {
    return {
      id,
      status: "warn",
      count: result.paths.length,
      summary: result.summary,
      next: result.remediationCommand
        ? `Verify in an elevated PowerShell (` +
          `Get-MpPreference | Select-Object -ExpandProperty ExclusionPath` +
          `), or add exclusions: ${result.remediationCommand}`
        : "Verify Windows Defender ExclusionPath in an elevated PowerShell.",
    };
  }
  return {
    id,
    status: "indeterminate",
    count: 0,
    summary: result.summary,
    next: result.remediationCommand
      ? `Verify Defender exclusions manually in an elevated PowerShell: ${result.remediationCommand}`
      : "Verify Windows Defender exclusions manually in Windows Security.",
  };
}
