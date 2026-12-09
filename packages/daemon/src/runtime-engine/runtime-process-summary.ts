import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { consumeKnownError } from "@harness-anything/kernel";
import { runProcessText } from "./process-text.ts";
import { scrubSecretText } from "./secret-scrub.ts";

export type ChildProcessCategory = "test" | "download" | "build" | "other";

export interface ProcessTableCommandRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly command: string;
}

export interface ChildProcessSummaryItem {
  readonly pid: number;
  readonly command: string;
  readonly category: ChildProcessCategory;
}

export interface ActiveChildProcessesSummary {
  readonly available: boolean;
  readonly processes: readonly ChildProcessSummaryItem[];
}

export type HostProcessTableResult =
  | { readonly available: true; readonly rows: readonly ProcessTableCommandRow[] }
  | { readonly available: false; readonly rows: readonly ProcessTableCommandRow[] };

const MAX_CHILD_PROCESSES = 10;
const MAX_COMMAND_CHARS = 240;

const WINDOWS_ENV_ALLOWLIST = new Set([
  "systemroot",
  "windir",
  "comspec",
  "path",
  "pathext",
  "temp",
  "tmp",
  "systemdrive",
  "programfiles",
  "programfiles(x86)",
  "programw6432",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "commonprogramw6432",
  "programdata",
  "psmodulepath",
  "userprofile",
  "appdata",
  "localappdata",
  "homedrive",
  "homepath",
]);

const DOWNLOAD_COMMAND_PATTERN =
  /\b(?:curl|wget|aria2c|invoke-webrequest|iwr|bitsadmin)\b|\bplaywright(?:\.cmd|\.exe)?\s+install\b|\b(?:electron|playwright|chromium)[^\r\n]{0,80}(?:install|download)\b|isolated-test-dependencies\b/iu;
const TEST_COMMAND_PATTERN =
  /\b(?:vitest|jest|mocha|pytest|cargo\s+test|go\s+test|run-node-tests|dispatch-isolated-test)\b|--test\b|\.test\.[cm]?[jt]sx?\b|\bnpm(?:\.cmd)?\s+(?:run\s+)?test\b/iu;
const BUILD_COMMAND_PATTERN =
  /\b(?:tsc|vite\s+build|esbuild|rollup|webpack|tsup|cargo\s+build)\b|\bnpm(?:\.cmd)?\s+run\s+build\b/iu;

function minimalWindowsEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && WINDOWS_ENV_ALLOWLIST.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

function scrubAndTruncateCommand(command: string): string {
  const scrubbed = scrubSecretText(command.trim().replace(/\s+/gu, " "));
  return scrubbed.length > MAX_COMMAND_CHARS ? `${scrubbed.slice(0, MAX_COMMAND_CHARS - 3)}...` : scrubbed;
}

export function classifyChildProcessCommand(command: string): ChildProcessCategory {
  if (DOWNLOAD_COMMAND_PATTERN.test(command)) return "download";
  if (TEST_COMMAND_PATTERN.test(command)) return "test";
  if (BUILD_COMMAND_PATTERN.test(command)) return "build";
  return "other";
}

export function parsePosixProcessCommandRows(output: string): readonly ProcessTableCommandRow[] {
  const rows: ProcessTableCommandRow[] = [];
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]),
      parentPid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(parentPid) || parentPid < 0) continue;
    rows.push({ pid, parentPid, command: match[3]! });
  }
  return rows;
}

export function parseWindowsProcessCommandRows(output: string): readonly ProcessTableCommandRow[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const rows: ProcessTableCommandRow[] = [];
  for (const record of records) {
    if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
    const row = record as {
      readonly ProcessId?: unknown;
      readonly ParentProcessId?: unknown;
      readonly Name?: unknown;
      readonly CommandLine?: unknown;
    };
    const pid = row.ProcessId,
      parentPid = row.ParentProcessId;
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid < 1 ||
      typeof parentPid !== "number" ||
      !Number.isSafeInteger(parentPid) ||
      parentPid < 0
    )
      continue;
    const cmdLine = typeof row.CommandLine === "string" ? row.CommandLine.trim() : "",
      name = typeof row.Name === "string" ? row.Name.trim() : "";
    rows.push({ pid, parentPid, command: cmdLine || name });
  }
  return rows;
}

/** Read the host process table synchronously; never throws so status reads degrade safely. */
export function readHostProcessTable(platform: NodeJS.Platform = process.platform): HostProcessTableResult {
  const timeoutMs = daemonRuntimePolicy.defaultValue.process.processTableTimeoutMs;
  try {
    if (platform === "win32") {
      const output = runProcessText(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress",
        ],
        undefined,
        minimalWindowsEnv(),
        timeoutMs,
      );
      return { available: true, rows: parseWindowsProcessCommandRows(output) };
    }
    const output = runProcessText("ps", ["-axo", "pid=,ppid=,args="], undefined, undefined, timeoutMs);
    return { available: true, rows: parsePosixProcessCommandRows(output) };
  } catch (error) {
    consumeKnownError(error);
    return { available: false, rows: [] };
  }
}

export function summarizeDescendantProcesses(
  rootPid: number,
  table: HostProcessTableResult,
): ActiveChildProcessesSummary {
  if (!table.available || !Number.isSafeInteger(rootPid) || rootPid < 1) {
    return { available: false, processes: [] };
  }
  const selected = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of table.rows) {
      if (!selected.has(row.pid) && selected.has(row.parentPid)) {
        selected.add(row.pid);
        changed = true;
      }
    }
  }
  const processes: ChildProcessSummaryItem[] = table.rows
    .filter((row) => row.pid !== rootPid && selected.has(row.pid))
    .sort((left, right) => left.pid - right.pid)
    .slice(0, MAX_CHILD_PROCESSES)
    .map((row) => {
      const command = scrubAndTruncateCommand(row.command);
      return {
        pid: row.pid,
        command,
        category: classifyChildProcessCommand(command),
      };
    });
  return { available: true, processes };
}
