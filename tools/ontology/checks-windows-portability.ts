import { hash as sha256 } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { loadGateAllowlist } from "../gate-allowlists/load-gate-allowlist.mjs";
import { listWorktreeFiles } from "../gates/git.mjs";
import { activeSharedScanContext, parseSharedSourceFile, readTextCachedSync } from "../gates/shared-scan-context.mjs";
import type { OntologyVerifyContext } from "./context.ts";
import { readPerFileDiskCache, writePerFileDiskCache } from "./scan-cache.ts";

const GATE_ID = "check-windows-portability";
const SCAN_ROOTS = ["packages", "tools"];
const SOURCE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const IGNORED_DIRS = new Set(["node_modules", "app-node_modules", "dist", "dist-electron", "out", "coverage", ".git"]);
const SELF_EXCLUDED_FILES = new Set([
  "tools/check-windows-portability.mjs",
  "tools/check-windows-portability.test.mjs",
  "tools/ontology/checks-windows-portability.ts",
]);

const RULE_SPECS = Object.freeze([
  { id: "hardcoded-tmp-sock", section: "hardcodedTmpSock", ref: "task_60653ee4139523060fac49b667" },
  { id: "unguarded-cmd-spawn", section: "unguardedCmdSpawn", ref: "task_60653ee4139523060fac49b667" },
  {
    id: "unguarded-posix-mode-assertion",
    section: "unguardedPosixModeAssertion",
    ref: "task_60653ee4139523060fac49b667",
  },
  { id: "unguarded-posix-shell-exec", section: "unguardedPosixShellExec", ref: "task_8dcc04f9af4d409c083fda162b" },
  {
    id: "unguarded-sigkill-signal-assertion",
    section: "unguardedSigkillSignalAssertion",
    ref: "task_8dcc04f9af4d409c083fda162b",
  },
  {
    id: "forbidden-powershell-cim-probe",
    section: "forbiddenPowershellCimProbe",
    ref: "task_8dcc04f9af4d409c083fda162b",
  },
]);

const TMP_SOCK_LITERAL_PATTERN = /(?:^|["'=\s{,(])\/(?:private\/)?tmp\/[^\s"'`},)]*\.sock\b/u;
const TMP_SOCK_TEMPLATE_PATTERN = /\/(?:private\/)?tmp\/[^`]*\.sock\b/u;
const CMD_SHIM_LITERAL_PATTERN = /\.(?:cmd|bat)$/iu;
const BARE_NPM_SHIM_PATTERN = /^(?:npm|npx|yarn|pnpm)$/iu;
const CMD_SPAWN_TEXT_HINT_PATTERN = /(?:\.cmd|\.bat|\b(?:npm|npx|yarn|pnpm)\b)/iu;
const ASSERT_EQUAL_CALLEE_PATTERN = /^assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)$/u;
const ASSERT_OK_CALLEE_PATTERN = /^assert(?:\.ok)?$/u;
const EXPECT_MATCHER_PATTERN = /^(?:toBe|toEqual|toStrictEqual)$/u;
const MODE_CONTEXT_PATTERN = /\.mode\b|\b(?:statSync|lstatSync|fstatSync|stat|lstat)\s*\(|\b\w*mode\b/iu;
const TEST_RUNNER_CALLEE_PATTERN = /^(?:test|describe|it)(?:\.\w+)?$/u;
const POSIX_SPAWN_CALLEES = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);
const POSIX_ONLY_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "which",
  "lsof",
  "pkill",
  "pgrep",
  "killall",
  "chmod",
  "chown",
  "mkfifo",
  "nohup",
]);
const POSIX_BIN_PATH_PATTERN = /^\/(?:usr\/)?s?bin\/.+/u;
const POSIX_BIN_PATH_PREFIX_PATTERN = /^\/(?:usr\/)?s?bin\//u;
const POSIX_EXEC_CALL_HINT_PATTERN = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/u;
const POSIX_EXEC_CMD_HINT_PATTERN =
  /\/(?:usr\/)?s?bin\/|["'`](?:sh|bash|zsh|dash|which|lsof|pkill|pgrep|killall|chmod|chown|mkfifo|nohup)["'`]/u;
const POSIX_TERMINATION_SIGNALS = new Set(["SIGKILL", "SIGTERM"]);
const SIGNAL_CONTEXT_PATTERN = /\bsignal(?:Code)?\b/iu;
const SIGNAL_IDENTIFIER_PATTERN = /^(?:signal|signalCode|\w+Signal|\w+SignalCode)$/u;
const POWERSHELL_CIM_PROBE_PATTERN = /\bGet-NetTCPConnection\b/iu;
const TEST_FILE_PATH_PATTERN =
  /(?:^|\/)(?:test|tests|__tests__|e2e|fixtures)\/|\.(?:test|spec|e2e|fixture)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

interface WinHit {
  rule: string;
  path: string;
  line: number;
  column: number;
  message: string;
}

export function scanWindowsPortabilityWithContext(ctx: OntologyVerifyContext): {
  ok: boolean;
  scannedFiles: number;
  violations: string[];
} {
  const root = ctx.rootDir;
  const allowlist = loadGateAllowlist(GATE_ID, {
    allowlistRoot: path.join(root, "tools/gate-allowlists"),
    requiredSections: RULE_SPECS.map((r) => r.section),
    report: false,
  });
  const frozenBySection = new Map(
    RULE_SPECS.map((r) => [r.section, readFrozenSection(allowlist[r.section], r.section)]),
  );

  const files = ctx
    .listFiles(SCAN_ROOTS)
    .filter((file) => SOURCE_FILE_PATTERN.test(file) && !file.endsWith(".d.ts") && !SELF_EXCLUDED_FILES.has(file))
    .sort();
  if (files.length === 0) {
    throw new Error(`${GATE_ID}: required scan roots (${SCAN_ROOTS.join(", ")}) contain no source files`);
  }

  const diskCache = activeSharedScanContext(root) ? readPerFileDiskCache(root, "ontology-win32-v1.json") : null;
  let cacheDirty = false;
  const hits: WinHit[] = [];

  for (const relativePath of files) {
    const text = ctx.readText(relativePath);
    const digest = diskCache ? sha256("sha256", text) : null;
    if (diskCache && digest) {
      const cached = diskCache[relativePath];
      if (cached && cached.digest === digest && Array.isArray(cached.hits)) {
        hits.push(...cached.hits);
        continue;
      }
    }

    const fileHits = scanSingleFile(relativePath, text, (rel) => ctx.getSourceFile(rel));
    hits.push(...fileHits);
    if (diskCache && digest) {
      diskCache[relativePath] = { digest, hits: fileHits };
      cacheDirty = true;
    }
  }
  if (diskCache && cacheDirty) {
    writePerFileDiskCache(root, "ontology-win32-v1.json", diskCache);
  }
  return evaluateRatchet(files.length, hits, frozenBySection);
}

export async function scanWindowsPortability(
  root = process.cwd(),
  options: { allowlistRoot?: string; report?: boolean } = {},
) {
  const allowlist = loadGateAllowlist(GATE_ID, {
    allowlistRoot: options.allowlistRoot,
    requiredSections: RULE_SPECS.map((rule) => rule.section),
    report: options.report,
  });
  const frozenBySection = new Map(
    RULE_SPECS.map((rule) => [rule.section, readFrozenSection(allowlist[rule.section], rule.section)]),
  );
  const files = collectScanFiles(root);
  if (files.length === 0)
    throw new Error(`${GATE_ID}: required scan roots (${SCAN_ROOTS.join(", ")}) contain no source files`);
  const hits: WinHit[] = [];
  for (const relativePath of files) {
    const text = readTextCachedSync(path.join(root, relativePath));
    hits.push(...scanSingleFile(relativePath, text, (rel) => parseSharedSourceFile(rel, text, scriptKindFor(rel))));
  }
  return evaluateRatchet(files.length, hits, frozenBySection);
}

function scanSingleFile(relativePath: string, text: string, getSf: (rel: string) => ts.SourceFile): WinHit[] {
  const checkTmpSock = text.includes("/tmp/") && text.includes(".sock");
  const checkCmdSpawn =
    (text.includes("spawnSync") || text.includes("execFileSync")) && CMD_SPAWN_TEXT_HINT_PATTERN.test(text);
  const checkModeAssert =
    (text.includes("0o600") || text.includes("0o700")) &&
    (text.includes("assert") || text.includes("expect")) &&
    (text.includes(".mode") ||
      text.includes("statSync") ||
      text.includes("lstatSync") ||
      text.includes("fstatSync") ||
      /\b\w+Mode\b/u.test(text));
  const scanPosixShell = POSIX_EXEC_CALL_HINT_PATTERN.test(text) && POSIX_EXEC_CMD_HINT_PATTERN.test(text);
  const scanSignalAssert =
    (text.includes("SIGKILL") || text.includes("SIGTERM")) &&
    (text.includes("assert") || text.includes("expect")) &&
    SIGNAL_CONTEXT_PATTERN.test(text);
  const scanPsCim = !TEST_FILE_PATH_PATTERN.test(relativePath) && POWERSHELL_CIM_PROBE_PATTERN.test(text);
  if (!checkTmpSock && !checkCmdSpawn && !checkModeAssert && !scanPosixShell && !scanSignalAssert && !scanPsCim) {
    return [];
  }
  const source = getSf(relativePath);
  const win32Flags =
    checkCmdSpawn || checkModeAssert || scanPosixShell || scanSignalAssert
      ? collectWin32Flags(source)
      : EMPTY_WIN32_FLAGS;
  const cmdBindings = checkCmdSpawn ? collectCmdVariableBindings(source, win32Flags) : new Map();
  const posixBindings = scanPosixShell ? collectPosixCommandBindings(source, win32Flags) : new Map();
  const fileHits: WinHit[] = [];
  const visit = (node: ts.Node) => {
    if (checkTmpSock) {
      const hit = detectHardcodedTmpSock(node, source, relativePath);
      if (hit) fileHits.push(hit);
    }
    if (checkCmdSpawn) {
      const hit = detectUnguardedCmdSpawn(node, source, relativePath, cmdBindings, win32Flags);
      if (hit) fileHits.push(hit);
    }
    if (checkModeAssert) {
      const hit = detectUnguardedPosixModeAssertion(node, source, relativePath, win32Flags);
      if (hit) fileHits.push(hit);
    }
    if (scanPosixShell) {
      const hit = detectUnguardedPosixShellExec(node, source, relativePath, posixBindings, win32Flags);
      if (hit) fileHits.push(hit);
    }
    if (scanSignalAssert) {
      const hit = detectUnguardedSigkillSignalAssertion(node, source, relativePath, win32Flags);
      if (hit) fileHits.push(hit);
    }
    if (scanPsCim) {
      const hit = detectForbiddenPowershellCimProbe(node, source, relativePath);
      if (hit) fileHits.push(hit);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return fileHits;
}

function collectScanFiles(root: string): string[] {
  const rawFiles = existsSync(path.join(root, ".git"))
    ? listWorktreeFiles(
        root,
        SCAN_ROOTS.filter((dir) => existsSync(path.join(root, dir))),
      )
    : walkFallbackFiles(root);
  return rawFiles
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => SOURCE_FILE_PATTERN.test(file) && !file.endsWith(".d.ts") && !SELF_EXCLUDED_FILES.has(file))
    .sort();
}

function walkFallbackFiles(root: string): string[] {
  const results: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) results.push(path.relative(root, fullPath).split(path.sep).join("/"));
    }
  };
  for (const dir of SCAN_ROOTS) {
    const fullDir = path.join(root, dir);
    if (existsSync(fullDir)) walk(fullDir);
  }
  return results;
}

function readFrozenSection(entries: any[], section: string): Map<string, number> {
  if (!Array.isArray(entries)) throw new Error(`${GATE_ID}: entries.${section} must be an array`);
  const byPath = new Map<string, number>();
  for (const entry of entries) {
    if (typeof entry.path !== "string" || entry.path.trim() === "" || entry.path.startsWith("/")) {
      throw new Error(`${GATE_ID}: entries.${section} entry must have a repository-relative path`);
    }
    if (!Number.isSafeInteger(entry.count) || entry.count <= 0) {
      throw new Error(`${GATE_ID}: entries.${section} entry for ${entry.path} must declare a positive integer count`);
    }
    if (byPath.has(entry.path)) throw new Error(`${GATE_ID}: duplicate entries.${section} path ${entry.path}`);
    byPath.set(entry.path, entry.count);
  }
  return byPath;
}

function evaluateRatchet(scannedFiles: number, hits: WinHit[], frozenBySection: Map<string, Map<string, number>>) {
  const violations: string[] = [];
  for (const rule of RULE_SPECS) {
    const ruleHits = hits.filter((hit) => hit.rule === rule.id);
    const hitsByPath = new Map<string, WinHit[]>();
    for (const hit of ruleHits) {
      const group = hitsByPath.get(hit.path) ?? [];
      group.push(hit);
      hitsByPath.set(hit.path, group);
    }
    const frozen = frozenBySection.get(rule.section)!;
    for (const [filePath, fileHits] of [...hitsByPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const allowedCount = frozen.get(filePath) ?? 0;
      if (fileHits.length <= allowedCount) continue;
      const reported = allowedCount === 0 ? fileHits : fileHits.slice(allowedCount);
      for (const hit of reported) {
        const suffix =
          allowedCount > 0 ? ` (file count ${fileHits.length} exceeds frozen baseline ${allowedCount})` : "";
        violations.push(`${hit.path}:${hit.line}:${hit.column}: [${hit.rule}] ${hit.message}${suffix}`);
      }
    }
    for (const [filePath, allowedCount] of [...frozen.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const actualCount = hitsByPath.get(filePath)?.length ?? 0;
      if (actualCount < allowedCount) {
        violations.push(
          `stale allowlist entry: ${filePath} [${rule.id}] has ${actualCount} occurrence(s), fewer than frozen baseline ${allowedCount} (lower or remove it in tools/gate-allowlists/${GATE_ID}.json)`,
        );
      }
    }
  }
  return { ok: violations.length === 0, scannedFiles, violations };
}

function detectHardcodedTmpSock(node: ts.Node, source: ts.SourceFile, relativePath: string): WinHit | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (!TMP_SOCK_LITERAL_PATTERN.test(node.text)) return null;
    return {
      rule: "hardcoded-tmp-sock",
      path: relativePath,
      ...lineCol(source, node.getStart(source)),
      message: `hardcoded POSIX /tmp socket literal ${JSON.stringify(node.text)}; use os.tmpdir() / mkdtempSync or a platform-neutral endpoint helper`,
    };
  }
  if (ts.isTemplateExpression(node)) {
    const raw = node.getText(source);
    if (!TMP_SOCK_TEMPLATE_PATTERN.test(raw)) return null;
    return {
      rule: "hardcoded-tmp-sock",
      path: relativePath,
      ...lineCol(source, node.getStart(source)),
      message: `hardcoded POSIX /tmp socket template ${raw}; use os.tmpdir() / mkdtempSync or a platform-neutral endpoint helper`,
    };
  }
  return null;
}

function collectCmdVariableBindings(source: ts.SourceFile, win32Flags: Win32Flags): Map<string, string> {
  const bindings = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const classification = classifyCommandExpression(node.initializer, source, bindings, win32Flags);
      if (classification !== null) bindings.set(node.name.text, classification);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return bindings;
}

function classifyCommandExpression(
  expr: ts.Expression,
  source: ts.SourceFile,
  bindings: Map<string, string>,
  win32Flags: Win32Flags,
): string | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    if (CMD_SHIM_LITERAL_PATTERN.test(unwrapped.text)) return "explicit-cmd";
    if (BARE_NPM_SHIM_PATTERN.test(unwrapped.text)) return "bare-npm";
    return null;
  }
  if (ts.isTemplateExpression(unwrapped)) {
    const tail = unwrapped.templateSpans.at(-1)?.literal.text ?? "";
    return CMD_SHIM_LITERAL_PATTERN.test(tail) ? "explicit-cmd" : null;
  }
  if (ts.isConditionalExpression(unwrapped)) {
    const polarity = conditionChecksWin32(unwrapped.condition, source, win32Flags);
    if (polarity === "is-win32") return classifyCommandExpression(unwrapped.whenTrue, source, bindings, win32Flags);
    if (polarity === "not-win32") return classifyCommandExpression(unwrapped.whenFalse, source, bindings, win32Flags);
    const left = classifyCommandExpression(unwrapped.whenTrue, source, bindings, win32Flags);
    const right = classifyCommandExpression(unwrapped.whenFalse, source, bindings, win32Flags);
    if (left === "explicit-cmd" || right === "explicit-cmd") return "explicit-cmd";
    if (left === "bare-npm" || right === "bare-npm") return "bare-npm";
    return null;
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = memberCalleeName(unwrapped.expression);
    if ((callee === "join" || callee === "resolve") && unwrapped.arguments.length > 0) {
      const lastArg = unwrapped.arguments.at(-1)!;
      if (
        (ts.isStringLiteral(lastArg) || ts.isNoSubstitutionTemplateLiteral(lastArg)) &&
        CMD_SHIM_LITERAL_PATTERN.test(lastArg.text)
      ) {
        return "explicit-cmd";
      }
    }
    return null;
  }
  if (ts.isIdentifier(unwrapped)) return bindings.get(unwrapped.text) ?? null;
  return null;
}

function detectUnguardedCmdSpawn(
  node: ts.Node,
  source: ts.SourceFile,
  relativePath: string,
  bindings: Map<string, string>,
  win32Flags: Win32Flags,
): WinHit | null {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return null;
  const callee = memberCalleeName(node.expression);
  if (callee !== "spawnSync" && callee !== "execFileSync") return null;
  const cmdArg = node.arguments[0];
  const classification = classifyCommandExpression(cmdArg, source, bindings, win32Flags);
  if (classification === null) return null;
  const optionsArg = extractSpawnOptionsArg(node);
  if (optionsArg && optionsEnableShell(optionsArg)) return null;
  if (classification === "bare-npm" && enclosingWin32GuardPresent(node, source, win32Flags)) return null;
  return {
    rule: "unguarded-cmd-spawn",
    path: relativePath,
    ...lineCol(source, node.getStart(source)),
    message: `${callee}(${cmdArg.getText(source).replace(/\s+/gu, " ")}, ...) invokes a Windows .cmd/npm shim without shell or cmdShellInvocation(...)`,
  };
}

function extractSpawnOptionsArg(callNode: ts.CallExpression): ts.Expression | null {
  if (callNode.arguments.length >= 3) return callNode.arguments[2];
  if (callNode.arguments.length === 2) {
    const second = unwrapExpression(callNode.arguments[1]);
    if (ts.isObjectLiteralExpression(second)) return second;
  }
  return null;
}

function optionsEnableShell(optionsNode: ts.Expression): boolean {
  const unwrapped = unwrapExpression(optionsNode);
  if (!ts.isObjectLiteralExpression(unwrapped)) return false;
  for (const prop of unwrapped.properties) {
    if (ts.isPropertyAssignment(prop) && propertyKeyName(prop.name) === "shell") {
      const value = unwrapExpression(prop.initializer);
      if (value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword) continue;
      if (ts.isIdentifier(value) && value.text === "undefined") continue;
      return true;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "shell") return true;
    if (ts.isSpreadAssignment(prop) && expressionProvidesEnabledShell(prop.expression)) return true;
  }
  return false;
}

function expressionProvidesEnabledShell(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isObjectLiteralExpression(unwrapped)) return optionsEnableShell(unwrapped);
  if (ts.isConditionalExpression(unwrapped))
    return expressionProvidesEnabledShell(unwrapped.whenTrue) || expressionProvidesEnabledShell(unwrapped.whenFalse);
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    return expressionProvidesEnabledShell(unwrapped.right);
  return false;
}

function detectUnguardedPosixModeAssertion(
  node: ts.Node,
  source: ts.SourceFile,
  relativePath: string,
  win32Flags: Win32Flags,
): WinHit | null {
  if (!ts.isCallExpression(node) || !matchesModeEqualityAssertion(node, source)) return null;
  if (!MODE_CONTEXT_PATTERN.test(node.getText(source))) return null;
  const unguardedOctal = findUnguardedPosixModeLiteral(node, source, win32Flags);
  if (!unguardedOctal || enclosingWin32GuardPresent(node, source, win32Flags)) return null;
  return {
    rule: "unguarded-posix-mode-assertion",
    path: relativePath,
    ...lineCol(source, node.getStart(source)),
    message: `POSIX-only mode assertion (${unguardedOctal}) lacks a Windows platform guard`,
  };
}

function collectPosixCommandBindings(source: ts.SourceFile, win32Flags: Win32Flags): Map<string, string> {
  const bindings = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const cmd = classifyPosixCommandExpression(node.initializer, source, bindings, win32Flags);
      if (cmd !== null) bindings.set(node.name.text, cmd);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return bindings;
}

function classifyPosixCommandExpression(
  expr: ts.Expression,
  source: ts.SourceFile,
  bindings: Map<string, string>,
  win32Flags: Win32Flags,
): string | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return POSIX_BIN_PATH_PATTERN.test(unwrapped.text) || POSIX_ONLY_COMMANDS.has(unwrapped.text)
      ? unwrapped.text
      : null;
  }
  if (ts.isTemplateExpression(unwrapped))
    return POSIX_BIN_PATH_PREFIX_PATTERN.test(unwrapped.head.text) ? unwrapped.getText(source) : null;
  if (ts.isConditionalExpression(unwrapped)) {
    const polarity = conditionChecksWin32(unwrapped.condition, source, win32Flags);
    if (polarity === "is-win32")
      return classifyPosixCommandExpression(unwrapped.whenTrue, source, bindings, win32Flags);
    if (polarity === "not-win32")
      return classifyPosixCommandExpression(unwrapped.whenFalse, source, bindings, win32Flags);
    return (
      classifyPosixCommandExpression(unwrapped.whenTrue, source, bindings, win32Flags) ??
      classifyPosixCommandExpression(unwrapped.whenFalse, source, bindings, win32Flags)
    );
  }
  if (ts.isIdentifier(unwrapped)) return bindings.get(unwrapped.text) ?? null;
  return null;
}

function detectUnguardedPosixShellExec(
  node: ts.Node,
  source: ts.SourceFile,
  relativePath: string,
  bindings: Map<string, string>,
  win32Flags: Win32Flags,
): WinHit | null {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return null;
  const callee = memberCalleeName(node.expression);
  if (callee === null || !POSIX_SPAWN_CALLEES.has(callee)) return null;
  const cmdArg = node.arguments[0];
  const posixCmd = classifyPosixCommandExpression(cmdArg, source, bindings, win32Flags);
  if (posixCmd === null || enclosingWin32GuardPresent(node, source, win32Flags)) return null;
  return {
    rule: "unguarded-posix-shell-exec",
    path: relativePath,
    ...lineCol(source, node.getStart(source)),
    message: `${callee}(${cmdArg.getText(source).replace(/\s+/gu, " ")}, ...) invokes POSIX-only command ${JSON.stringify(posixCmd)} without a Windows platform guard`,
  };
}

function detectUnguardedSigkillSignalAssertion(
  node: ts.Node,
  source: ts.SourceFile,
  relativePath: string,
  win32Flags: Win32Flags,
): WinHit | null {
  if (!ts.isCallExpression(node)) return null;
  const unguardedSignal = extractUnguardedSignalAssertion(node, source, win32Flags);
  if (unguardedSignal === null || enclosingWin32GuardPresent(node, source, win32Flags)) return null;
  return {
    rule: "unguarded-sigkill-signal-assertion",
    path: relativePath,
    ...lineCol(source, node.getStart(source)),
    message: `POSIX-only child signal assertion (${JSON.stringify(unguardedSignal)}) lacks a Windows platform guard`,
  };
}

function extractUnguardedSignalAssertion(
  callNode: ts.CallExpression,
  source: ts.SourceFile,
  win32Flags: Win32Flags,
): string | null {
  const exprText = callNode.expression.getText(source);
  if (ASSERT_EQUAL_CALLEE_PATTERN.test(exprText) && callNode.arguments.length >= 2) {
    return matchSignalAssertionPair(callNode.arguments[0], callNode.arguments[1], source, win32Flags);
  }
  if (
    ts.isPropertyAccessExpression(callNode.expression) &&
    EXPECT_MATCHER_PATTERN.test(callNode.expression.name.text) &&
    ts.isCallExpression(callNode.expression.expression) &&
    ts.isIdentifier(callNode.expression.expression.expression) &&
    callNode.expression.expression.expression.text === "expect" &&
    callNode.expression.expression.arguments.length >= 1 &&
    callNode.arguments.length >= 1
  ) {
    return matchSignalAssertionPair(
      callNode.expression.expression.arguments[0],
      callNode.arguments[0],
      source,
      win32Flags,
    );
  }
  if (ASSERT_OK_CALLEE_PATTERN.test(exprText) && callNode.arguments.length >= 1) {
    const condition = unwrapExpression(callNode.arguments[0]);
    if (
      ts.isBinaryExpression(condition) &&
      (condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
    ) {
      return matchScalarSignalPair(condition.left, condition.right, source, win32Flags);
    }
  }
  return null;
}

function matchSignalAssertionPair(
  left: ts.Expression,
  right: ts.Expression,
  source: ts.SourceFile,
  win32Flags: Win32Flags,
): string | null {
  const scalar = matchScalarSignalPair(left, right, source, win32Flags);
  if (scalar !== null) return scalar;
  const leftU = unwrapExpression(left);
  const rightU = unwrapExpression(right);
  if (ts.isArrayLiteralExpression(leftU) && ts.isArrayLiteralExpression(rightU)) {
    const len = Math.min(leftU.elements.length, rightU.elements.length);
    for (let i = 0; i < len; i += 1) {
      const hit = matchScalarSignalPair(leftU.elements[i], rightU.elements[i], source, win32Flags);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function matchScalarSignalPair(
  left: ts.Expression,
  right: ts.Expression,
  source: ts.SourceFile,
  win32Flags: Win32Flags,
): string | null {
  if (matchesSignalSubject(left)) {
    const sig = findUnguardedPosixSignalLiteral(right, source, win32Flags);
    if (sig !== null) return sig;
  }
  if (matchesSignalSubject(right)) {
    const sig = findUnguardedPosixSignalLiteral(left, source, win32Flags);
    if (sig !== null) return sig;
  }
  return null;
}

function matchesSignalSubject(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isPropertyAccessExpression(unwrapped))
    return unwrapped.name.text === "signal" || unwrapped.name.text === "signalCode";
  if (ts.isElementAccessExpression(unwrapped) && ts.isStringLiteralLike(unwrapped.argumentExpression)) {
    return unwrapped.argumentExpression.text === "signal" || unwrapped.argumentExpression.text === "signalCode";
  }
  return ts.isIdentifier(unwrapped) && SIGNAL_IDENTIFIER_PATTERN.test(unwrapped.text);
}

function findUnguardedPosixSignalLiteral(
  expr: ts.Expression,
  source: ts.SourceFile,
  win32Flags: Win32Flags,
): string | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isConditionalExpression(unwrapped)) {
    const polarity = conditionChecksWin32(unwrapped.condition, source, win32Flags);
    if (polarity === "is-win32") return findUnguardedPosixSignalLiteral(unwrapped.whenTrue, source, win32Flags);
    if (polarity === "not-win32") return findUnguardedPosixSignalLiteral(unwrapped.whenFalse, source, win32Flags);
    return (
      findUnguardedPosixSignalLiteral(unwrapped.whenTrue, source, win32Flags) ??
      findUnguardedPosixSignalLiteral(unwrapped.whenFalse, source, win32Flags)
    );
  }
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return POSIX_TERMINATION_SIGNALS.has(unwrapped.text) ? unwrapped.text : null;
  }
  return null;
}

function detectForbiddenPowershellCimProbe(node: ts.Node, source: ts.SourceFile, relativePath: string): WinHit | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (!POWERSHELL_CIM_PROBE_PATTERN.test(node.text)) return null;
    return {
      rule: "forbidden-powershell-cim-probe",
      path: relativePath,
      ...lineCol(source, node.getStart(source)),
      message: `production code invokes slow PowerShell CIM probe Get-NetTCPConnection (${JSON.stringify(node.text.slice(0, 80))}); use native netstat.exe -ano`,
    };
  }
  if (ts.isTemplateExpression(node)) {
    const raw = node.getText(source);
    if (!POWERSHELL_CIM_PROBE_PATTERN.test(raw)) return null;
    return {
      rule: "forbidden-powershell-cim-probe",
      path: relativePath,
      ...lineCol(source, node.getStart(source)),
      message: `production code invokes slow PowerShell CIM probe Get-NetTCPConnection (${raw.slice(0, 80)}); use native netstat.exe -ano`,
    };
  }
  return null;
}

function matchesModeEqualityAssertion(callNode: ts.CallExpression, source: ts.SourceFile): boolean {
  if (ASSERT_EQUAL_CALLEE_PATTERN.test(callNode.expression.getText(source))) return true;
  return (
    ts.isPropertyAccessExpression(callNode.expression) &&
    EXPECT_MATCHER_PATTERN.test(callNode.expression.name.text) &&
    callNode.expression.expression.getText(source).startsWith("expect(")
  );
}

function findUnguardedPosixModeLiteral(
  callNode: ts.CallExpression,
  source: ts.SourceFile,
  win32Flags: Win32Flags,
): string | null {
  let found: string | null = null;
  const search = (node: ts.Node) => {
    if (found !== null) return;
    if (ts.isConditionalExpression(node) && conditionChecksWin32(node.condition, source, win32Flags) !== null) {
      const polarity = conditionChecksWin32(node.condition, source, win32Flags);
      search(polarity === "is-win32" ? node.whenTrue : node.whenFalse);
      return;
    }
    if (ts.isNumericLiteral(node)) {
      const raw = node.getText(source);
      if (raw === "0o600" || raw === "0o700") {
        found = raw;
        return;
      }
    }
    ts.forEachChild(node, search);
  };
  for (const arg of callNode.arguments) search(arg);
  return found;
}

interface Win32Flags {
  readonly win32BoolNames: Set<string>;
  readonly notWin32BoolNames: Set<string>;
  readonly skipFlags: Set<string>;
}
const EMPTY_WIN32_FLAGS: Win32Flags = Object.freeze({
  win32BoolNames: new Set(),
  notWin32BoolNames: new Set(),
  skipFlags: new Set(),
});

function collectWin32Flags(source: ts.SourceFile): Win32Flags {
  const win32BoolNames = new Set<string>();
  const notWin32BoolNames = new Set<string>();
  const skipFlags = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpression(node.initializer);
      const polarity = conditionChecksWin32(init, source, EMPTY_WIN32_FLAGS);
      if (polarity === "is-win32") {
        win32BoolNames.add(node.name.text);
        skipFlags.add(node.name.text);
      } else if (polarity === "not-win32") {
        notWin32BoolNames.add(node.name.text);
      } else if (
        ts.isConditionalExpression(init) &&
        conditionChecksWin32(init.condition, source, EMPTY_WIN32_FLAGS) === "is-win32"
      ) {
        if (unwrapExpression(init.whenTrue).kind !== ts.SyntaxKind.FalseKeyword) skipFlags.add(node.name.text);
      } else if (
        ts.isBinaryExpression(init) &&
        init.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        conditionChecksWin32(init.left, source, EMPTY_WIN32_FLAGS) === "is-win32"
      ) {
        skipFlags.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { win32BoolNames, notWin32BoolNames, skipFlags };
}

function enclosingWin32GuardPresent(
  node: ts.Node,
  source: ts.SourceFile,
  win32Flags: Win32Flags = EMPTY_WIN32_FLAGS,
): boolean {
  let child: ts.Node = node;
  for (let current: ts.Node | undefined = node.parent; current; child = current, current = current.parent) {
    if (ts.isIfStatement(current)) {
      const polarity = conditionChecksWin32(current.expression, source, win32Flags);
      if (polarity === "not-win32" && current.thenStatement === child) return true;
      if (polarity === "is-win32" && current.elseStatement === child) return true;
    }
    if (ts.isConditionalExpression(current)) {
      const polarity = conditionChecksWin32(current.condition, source, win32Flags);
      if (polarity === "not-win32" && current.whenTrue === child) return true;
      if (polarity === "is-win32" && current.whenFalse === child) return true;
    }
    if (ts.isBinaryExpression(current)) {
      const polarity = conditionChecksWin32(current.left, source, win32Flags);
      if (
        current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        polarity === "not-win32" &&
        current.right === child
      )
        return true;
      if (
        current.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
        polarity === "is-win32" &&
        current.right === child
      )
        return true;
    }
    if (ts.isBlock(current) || ts.isSourceFile(current)) {
      for (const stmt of current.statements) {
        if (stmt.pos >= child.pos) break;
        if (statementExitsEarlyOnWin32(stmt, source, win32Flags)) return true;
      }
    }
    if (ts.isCallExpression(current) && testCallSkipsWin32(current, source, win32Flags)) return true;
  }
  return false;
}

function conditionChecksWin32(
  expr: ts.Expression,
  source: ts.SourceFile,
  win32Flags: Win32Flags = EMPTY_WIN32_FLAGS,
): "is-win32" | "not-win32" | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    if (win32Flags.win32BoolNames.has(unwrapped.text)) return "is-win32";
    if (win32Flags.notWin32BoolNames.has(unwrapped.text)) return "not-win32";
  }
  if (ts.isPrefixUnaryExpression(unwrapped) && unwrapped.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = conditionChecksWin32(unwrapped.operand, source, win32Flags);
    if (inner === "is-win32") return "not-win32";
    if (inner === "not-win32") return "is-win32";
  }
  const text = unwrapped.getText(source);
  if (!/(?:process\.)?platform\b/u.test(text)) return null;
  if (/(?:process\.)?platform\s*!==?\s*["']win32["']/u.test(text)) return "not-win32";
  if (/(?:process\.)?platform\s*===?\s*["'](?:linux|darwin)["']/u.test(text)) return "not-win32";
  if (/(?:process\.)?platform\s*===?\s*["']win32["']/u.test(text)) return "is-win32";
  return null;
}

function statementExitsEarlyOnWin32(stmt: ts.Statement, source: ts.SourceFile, win32Flags: Win32Flags): boolean {
  if (!ts.isIfStatement(stmt) || conditionChecksWin32(stmt.expression, source, win32Flags) !== "is-win32") return false;
  return /\b(?:return|continue|skip)\b/u.test(stmt.thenStatement.getText(source));
}

function testCallSkipsWin32(callNode: ts.CallExpression, source: ts.SourceFile, win32Flags: Win32Flags): boolean {
  if (!TEST_RUNNER_CALLEE_PATTERN.test(callNode.expression.getText(source))) return false;
  for (const arg of callNode.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (ts.isPropertyAssignment(prop) && propertyKeyName(prop.name) === "skip") {
        const init = unwrapExpression(prop.initializer);
        if (ts.isIdentifier(init) && win32Flags.skipFlags.has(init.text)) return true;
        if (/win32/u.test(init.getText(source))) return true;
      }
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "skip" && win32Flags.skipFlags.has("skip"))
        return true;
    }
  }
  return false;
}

function memberCalleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression))
    return expression.argumentExpression.text;
  return null;
}

function propertyKeyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:ts|mts|cts)$/u.test(file)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function lineCol(source: ts.SourceFile, position: number): { line: number; column: number } {
  const { line, character } = source.getLineAndCharacterOfPosition(position);
  return { line: line + 1, column: character + 1 };
}
