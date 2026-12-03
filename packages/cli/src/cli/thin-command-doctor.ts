import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { daemonProtocolCommands } from "@harness-anything/daemon/internal/protocol/daemon-protocol-commands";
import { globalOption, stripGlobals } from "./thin-command-flags.ts";
import { cliCommandDomains, clientLocalCommands, firstCliCommandIndex } from "./thin-command-help.ts";
import { parseThinCommand } from "./thin-command.ts";

export interface DoctorFinding {
  readonly path: string;
  readonly line: number;
  readonly command: string;
  readonly code: string;
  readonly reason: string;
}

export interface DoctorReport {
  readonly checked: number;
  readonly findings: readonly DoctorFinding[];
}

export interface DoctorCommand {
  readonly line: number;
  readonly command: string;
}

// Commands the entry dispatches before parseThinCommand (daemon control, offline storage, meta, GUI)
// have no descriptor-driven flag parse, so doctor can only prove their command path still exists.
// Every other invocation goes through parseThinCommand itself — the same pipeline the CLI runs.
const doctorLocalRoots: readonly string[] = [
    "backup",
    "capabilities",
    "daemon",
    "doctor",
    "events",
    "fde",
    "gui",
    "restore",
    "version",
  ],
  doctorLocalPaths: readonly (readonly string[])[] = Object.freeze([
    ["backup"],
    ["capabilities"],
    ["doctor"],
    ["doctor", "commands"],
    ["doctor", "health"],
    ["doctor", "storage"],
    ["restore"],
    ["events", "tail"],
    ["version"],
    ...clientLocalCommands.map((command) => command.path.filter((token) => !token.startsWith("-"))),
    ...daemonProtocolCommands
      .filter((command) => command.path[0] === "daemon" || command.id === "edge-auto-upgrade")
      .map((command) => command.path.filter((token) => !token.startsWith("-"))),
  ]);

const doctorDocDirs = [
    "harness/context",
    "harness/governance",
    "docs-release",
    "packages/preset/assets/software-coding/templates",
  ],
  doctorDocFiles = ["AGENTS.md", "CLAUDE.md"],
  doctorSourceFiles = ["packages/kernel/src/domain/task-lifecycle-review-transitions.ts"],
  doctorSkipDirs: readonly string[] = [
    ".git",
    ".harness",
    ".worktrees",
    "app-node_modules",
    "coverage",
    "dist",
    "node_modules",
    "out",
  ];

export function doctorInvocation(
  argv: readonly string[],
):
  | { readonly ok: true; readonly mode: "health" | "commands" | "storage"; readonly rootDir: string }
  | { readonly ok: false; readonly reason: string } {
  const rest = stripGlobals(argv),
    args = rest.slice(rest.indexOf("doctor") + 1),
    rootDir = path.resolve(globalOption(argv, "--root") ?? process.cwd());
  if (args.length > 1 || (args.length === 1 && !["commands", "health", "storage"].includes(args[0]!)))
    return { ok: false, reason: "Use ha doctor [commands|health|storage] [--root <path>] [--json]." };
  return existsSync(rootDir)
    ? {
        ok: true,
        mode: args[0] === "commands" ? "commands" : args[0] === "storage" ? "storage" : "health",
        rootDir,
      }
    : { ok: false, reason: `--root ${rootDir} does not exist.` };
}

export async function runDoctorStorage(rootDir: string, json: boolean): Promise<number> {
  const { measureLocalRootStorage } = await import("@harness-anything/daemon");
  const report = measureLocalRootStorage(rootDir);
  if (json) {
    console.log(JSON.stringify({ ...report, ok: true }));
    return 0;
  }
  if (!report.exists) {
    console.log(`doctor storage: ${report.localRoot} does not exist.`);
    return 0;
  }
  const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} B`;
  };
  const lines = [
    `doctor storage: ${report.relativeLocalRoot} (${formatBytes(report.totalBytes)} apparent, ${report.totalFiles} files)`,
    `  authoritative: ${formatBytes(report.byClass.authoritative.bytes)} (${report.byClass.authoritative.files} files)`,
    `  derived:       ${formatBytes(report.byClass.derived.bytes)} (${report.byClass.derived.files} files)`,
    `  unrecognized:  ${formatBytes(report.byClass.unrecognized.bytes)} (${report.byClass.unrecognized.files} files)`,
    ...report.entries.map((entry) => {
      const nonZeroClasses = (["authoritative", "derived", "unrecognized"] as const).filter(
        (kind) => entry.byClass[kind].files > 0,
      );
      const mixedNote =
        nonZeroClasses.length > 1
          ? ` [mixed: ${nonZeroClasses.map((kind) => `${kind}=${formatBytes(entry.byClass[kind].bytes)}`).join(", ")}]`
          : "";
      return `  [${entry.classification}] ${entry.name}\t${formatBytes(entry.bytes)}\t(${entry.files} files)${mixedNote}`;
    }),
    ...(report.highlights.length > 0
      ? [
          "  highlights:",
          ...report.highlights.map(
            (item) =>
              `    [${item.classification}] ${item.path}\t${formatBytes(item.bytes)}\t(${item.files} files) — ${item.note}`,
          ),
        ]
      : []),
  ];
  console.log(lines.join("\n"));
  return 0;
}

export function renderDoctorReport(report: DoctorReport, json: boolean): number {
  const failed = report.findings.length > 0;
  if (json) {
    console.log(
      JSON.stringify({
        schema: "doctor-command-drift/v1",
        ok: !failed,
        checked: report.checked,
        findings: report.findings,
      }),
    );
    return failed ? 1 : 0;
  }
  for (const finding of report.findings)
    console.log(`${finding.path}:${finding.line} — ${finding.command} — ${finding.code}: ${finding.reason}`);
  console.log(
    failed
      ? `doctor: ${report.findings.length} stale command reference(s) (${report.checked} commands checked)`
      : `doctor: ok (${report.checked} commands checked)`,
  );
  return failed ? 1 : 0;
}

export function runDoctor(rootDir: string): DoctorReport {
  const findings: DoctorFinding[] = [];
  let checked = 0;
  for (const file of authoredCommandReferenceFiles(rootDir)) {
    const relative = path.relative(rootDir, file),
      source = readFileSync(file, "utf8");
    for (const hit of file.endsWith(".md") ? extractDoctorCommands(source) : extractSourceDoctorCommands(source)) {
      const args = tokenizeCommand(hit.command).slice(1);
      if (args.length === 0 || args.some((token) => /[`$*|…]/u.test(token) || token === "...")) continue;
      checked += 1;
      const verdict = validateInvocation(args, rootDir);
      if (
        !verdict.ok &&
        (/[<>]/u.test(args[0] ?? "") ||
          ((relative.startsWith("packages/preset/assets/software-coding/templates/") ||
            doctorSourceFiles.includes(relative)) &&
            verdict.code !== "command_not_found") ||
          (args.some((token) => /[<>]/u.test(token)) && verdict.code !== "command_not_found"))
      )
        continue;
      if (!verdict.ok)
        findings.push({
          path: relative,
          line: hit.line,
          command: hit.command,
          code: verdict.code,
          reason: verdict.reason,
        });
    }
  }
  return { checked, findings };
}

function authoredCommandReferenceFiles(rootDir: string): readonly string[] {
  const files = new Set<string>();
  for (const relative of doctorDocDirs) {
    const directory = path.join(rootDir, relative);
    if (existsSync(directory)) collectMarkdown(directory, files);
  }
  for (const name of doctorDocFiles) {
    const file = path.join(rootDir, name);
    if (existsSync(file)) files.add(file);
  }
  for (const name of doctorSourceFiles) {
    const file = path.join(rootDir, name);
    if (existsSync(file)) files.add(file);
  }
  collectAgentsDirs(rootDir, files);
  return [...files].sort();
}

function extractSourceDoctorCommands(source: string): readonly DoctorCommand[] {
  const commands: DoctorCommand[] = [];
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    for (const match of line.matchAll(/\bha\s+[^"'`\n]+/gu))
      commands.push({ line: index + 1, command: match[0].trim() });
  }
  return commands;
}

function collectMarkdown(directory: string, files: Set<string>): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!doctorSkipDirs.includes(entry.name)) collectMarkdown(full, files);
    } else if (entry.isFile() && entry.name.endsWith(".md")) files.add(full);
  }
}

function collectAgentsDirs(directory: string, files: Set<string>): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || doctorSkipDirs.includes(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.name === ".agents") collectMarkdown(full, files);
    else collectAgentsDirs(full, files);
  }
}

// Extraction contract: inside a fenced code block, a line starting with `ha ` (after an optional
// shell prompt prefix) is an invocation; outside fences, an inline `ha ...` code span is. The
// command text ends at the next backtick or at end of line.
export function extractDoctorCommands(source: string): readonly DoctorCommand[] {
  const lines = source.split(/\r?\n/u),
    commands: DoctorCommand[] = [];
  let fenceMark: string | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!,
      fence = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence) {
      const mark = fence[1]![0]!;
      if (fenceMark === undefined) fenceMark = mark;
      else if (mark === fenceMark) fenceMark = undefined;
      continue;
    }
    if (fenceMark !== undefined) {
      let text = line;
      const startLine = index;
      while (/\\\s*$/u.test(text) && index + 1 < lines.length && !/^\s*(`{3,}|~{3,})/u.test(lines[index + 1]!))
        text = `${text.replace(/\\\s*$/u, " ")}${lines[++index]}`;
      const candidate = text.replace(/^\s*[$>#]\s+/u, "");
      if (/^ha(?:\s|$)/u.test(candidate))
        commands.push({ line: startLine + 1, command: (candidate.split("`")[0] ?? candidate).trim() });
      continue;
    }
    for (const match of line.matchAll(/`([^`\n]+)`/gu)) {
      const span = match[1].trim();
      if (/^ha(?:\s|$)/u.test(span)) commands.push({ line: index + 1, command: span });
    }
  }
  return commands;
}

function tokenizeCommand(command: string): readonly string[] {
  const tokens: string[] = [];
  let current = "",
    quote: string | undefined;
  const push = () => {
    if (current !== "") tokens.push(current);
    current = "";
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote === undefined && /\s/u.test(char)) {
      push();
      continue;
    }
    // A word-initial # is a shell comment; shell operators and redirections end the invocation.
    if (quote === undefined && current === "" && (char === "#" || char === "&" || char === "|" || char === ";")) break;
    if (char === "'" || char === '"') {
      if (quote === char) quote = undefined;
      else if (quote === undefined) quote = char;
      else current += char;
      continue;
    }
    if (char === "\\" && quote !== "'" && index + 1 < command.length) {
      current += command[index + 1]!;
      index += 1;
      continue;
    }
    current += char;
  }
  push();
  return tokens;
}

type DoctorVerdict = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string };

const doctorOk: DoctorVerdict = { ok: true };

function validateInvocation(args: readonly string[], rootDir: string): DoctorVerdict {
  if (args.includes("--version") || args.includes("-v")) return doctorOk;
  // The dispatcher resolves the command word like firstCliCommand: it skips every leading option,
  // so `ha --verbose daemon status` still routes to daemon control and bare `ha --help` renders help.
  const at = firstCliCommandIndex(args),
    root = at < 0 ? undefined : args[at];
  if (args.includes("--help"))
    return root === undefined || cliCommandDomains.includes(root) || doctorLocalRoots.includes(root)
      ? doctorOk
      : { ok: false, code: "command_not_found", reason: `${root} is not a command domain.` };
  const localSubcommands: Readonly<Record<string, readonly string[]>> = {
    migrate: ["ledger"],
    edge: ["upgrade", "auto-upgrade"],
  };
  const subcommands = root ? localSubcommands[root] : undefined;
  const local =
    root !== undefined && (subcommands ? subcommands.includes(args[at + 1] ?? "") : doctorLocalRoots.includes(root));
  if (local) {
    const words = args.slice(at),
      firstFlag = words.findIndex((token, index) => index > 0 && token.startsWith("-")),
      leading = firstFlag < 0 ? words : words.slice(0, firstFlag);
    if (leading.length === 1 && leading[0] === "daemon") return doctorOk;
    return doctorLocalPaths.some((commandPath) => commandPath.every((token, index) => leading[index] === token))
      ? doctorOk
      : {
          ok: false,
          code: "command_not_found",
          reason: `${leading.join(" ")} names no command in the CLI surface.`,
        };
  }
  const parsed = parseThinCommand(args, rootDir);
  return parsed.ok
    ? doctorOk
    : {
        ok: false,
        code: parsed.code === "unsupported_command" ? "command_not_found" : parsed.code,
        reason: parsed.nextAction,
      };
}
