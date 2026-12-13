import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { checkGateManifestInvariants } from "../check-gate-manifest-invariants.mjs";
import { checkGateSurface } from "../check-gate-surface.mjs";
import { checkIntegrationTestShards } from "../check-integration-test-shards.mjs";
import { checkSyncSubprocess } from "../check-sync-subprocess-lib.ts";
import { loadGateAllowlist, patternEntries, entryJoinedValues } from "../gate-allowlists/load-gate-allowlist.mjs";
import { lineNumber } from "../gates/ontology-gate-lib.mjs";
import { deriveTestTierManifest, isGuiVitestFile } from "../test-tier-manifest.mjs";
import { validateManifest } from "../node-test-runner-lib.mjs";
import { evaluateFallbackBoundaries } from "./checks-fallback-boundaries.ts";
import { scanWindowsPortabilityWithContext } from "./checks-windows-portability.ts";
import type { CheckResult } from "./checks-ontology.ts";
import { CODE_FILE_RE, type OntologyVerifyContext } from "./context.ts";

const FILE_COMPLEXITY_MAX_LINES = 2000;

export async function runFileComplexityCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  // Zero-exemption ratchet: source and test files share the hard 2000-line ceiling.
  const files = ctx
    .listFiles(["packages", "tools"])
    .filter((file) => /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(file) && !file.endsWith(".d.ts"));
  const violations: string[] = [];
  for (const rel of files) {
    const body = ctx.readText(rel);
    const lines = body.length === 0 ? 0 : body.split(/\r?\n/u).length;
    if (lines > FILE_COMPLEXITY_MAX_LINES) {
      violations.push(
        `${rel}: ${lines} lines exceeds max ${FILE_COMPLEXITY_MAX_LINES}; split this file by responsibility instead of shaving lines`,
      );
    }
  }
  return {
    id: "check-file-complexity",
    ok: violations.length === 0,
    violations,
    summary: `${files.length} files <= ${FILE_COMPLEXITY_MAX_LINES} lines (zero-allowlist ratchet)`,
  };
}

export async function runSyncSubprocessCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const sites = checkSyncSubprocess(ctx);
  return {
    id: "check-sync-subprocess",
    ok: sites.findings.length === 0,
    violations: sites.findings,
    summary: `${sites.sitesCount} frozen sync subprocess sites verified`,
  };
}

export async function runWindowsPortabilityCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const result = scanWindowsPortabilityWithContext(ctx);
  return {
    id: "check-windows-portability",
    ok: result.violations.length === 0,
    violations: result.violations,
    summary: `${result.scannedFiles} files checked for Windows portability`,
  };
}

export async function runFallbackBoundariesCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const result = await evaluateFallbackBoundaries(ctx);
  return {
    id: "check-fallback-boundaries",
    ok: result.violations.length === 0,
    violations: result.violations,
    summary: result.summary,
  };
}

const PRODUCT_SOURCE_RE = /^packages\/(?:[^/]+\/src|[^/]+\/[^/]+\/src)\/.*\.(?:ts|tsx|mts|cts|js|jsx|mjs)$/u;

function literalPartsOf(node: ts.Node, source: ts.SourceFile): Array<{ text: string; start: number }> {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [{ text: node.text, start: node.getStart(source) }];
  }
  if (ts.isTemplateExpression(node)) {
    return [
      { text: node.head.text, start: node.head.getStart(source) },
      ...node.templateSpans.map((span) => ({ text: span.literal.text, start: span.literal.getStart(source) })),
    ];
  }
  return [];
}

function literalNamesDirectory(literal: string): boolean {
  const pathText = literal.split("#")[0];
  if (pathText.endsWith("/")) return true;
  const lastSegment = pathText.slice(pathText.lastIndexOf("/") + 1);
  return !/\.[A-Za-z0-9]+$/u.test(lastSegment);
}

export async function runSelfRepoPathLiteralsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const allowlist = loadGateAllowlist("check-self-repo-path-literals", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: ["forbiddenDirectories", "allowlistedUsages"],
    report: false,
  });
  const forbidden = allowlist.forbiddenDirectories.map((e: any) => e.value as string);
  const allowlisted = new Map<string, { path: string; prefix: string }>();
  for (const entry of allowlist.allowlistedUsages) {
    for (const prefix of entry.prefixes ?? []) {
      allowlisted.set(`${entry.path}\u0000${prefix}`, { path: entry.path, prefix });
    }
  }
  const files = ctx.listFiles(["packages"]).filter((f) => PRODUCT_SOURCE_RE.test(f));
  const violations: string[] = [];
  const usedKeys = new Set<string>();
  for (const rel of files) {
    const text = ctx.readText(rel);
    if (!forbidden.some((prefix: string) => text.includes(prefix))) continue;
    const sf = ctx.getSourceFile(rel);
    const visit = (node: ts.Node): void => {
      for (const part of literalPartsOf(node, sf)) {
        if (!literalNamesDirectory(part.text)) continue;
        for (const prefix of forbidden) {
          if (!part.text.startsWith(prefix)) continue;
          const key = `${rel}\u0000${prefix}`;
          if (allowlisted.has(key)) {
            usedKeys.add(key);
            continue;
          }
          const { line, character } = sf.getLineAndCharacterOfPosition(part.start);
          violations.push(
            `${rel}:${line + 1}:${character + 1}: repo-root directory literal ${JSON.stringify(part.text)} matches ${JSON.stringify(prefix)}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  for (const [key, entry] of allowlisted) {
    if (!usedKeys.has(key)) {
      violations.push(
        `stale allowlist entry: ${entry.path} no longer contains a directory literal matching ${JSON.stringify(entry.prefix)}`,
      );
    }
  }
  return {
    id: "check-self-repo-path-literals",
    ok: violations.length === 0,
    violations,
    summary: `${files.length} product source files checked`,
  };
}

export async function runTestTempCleanupCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const testFiles = ctx
    .listFiles(["packages"])
    .filter((f) => /^packages\/[^/]+\/test\/.*\.(?:ts|tsx|js|mjs)$/u.test(f));
  const violations: string[] = [];
  for (const rel of testFiles) {
    const text = ctx.readText(rel);
    if (!text.includes("rmSync")) continue;
    const sf = ctx.getSourceFile(rel);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.arguments.length >= 2) {
        const expr = node.expression;
        const callee = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)
              ? expr.argumentExpression.text
              : null;
        const opts = node.arguments[1];
        if (callee === "rmSync" && opts && ts.isObjectLiteralExpression(opts)) {
          const hasRecursive = opts.properties.some((prop) => {
            if (!ts.isPropertyAssignment(prop)) return false;
            const name = ts.isIdentifier(prop.name)
              ? prop.name.text
              : ts.isStringLiteralLike(prop.name)
                ? prop.name.text
                : null;
            return name === "recursive" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
          });
          if (hasRecursive) {
            const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            violations.push(
              `${rel}:${line + 1}:${character + 1}: bare recursive rmSync(...) is forbidden in tests; use removeTempRepository(...) from tools/fixtures/remove-temp-repository.ts`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return {
    id: "check-test-temp-cleanup",
    ok: violations.length === 0,
    violations,
    summary: `${testFiles.length} test files checked`,
  };
}

export async function runForbiddenSymbolsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const allowlist = loadGateAllowlist("scan-forbidden-symbols", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: ["forbiddenSymbols"],
    report: false,
  });
  const forbidden = patternEntries(allowlist.forbiddenSymbols);
  const files = ctx.listFiles(["packages"]).filter((f) => /\.(?:ts|mts|js|mjs)$/u.test(f) && !f.endsWith(".d.ts"));
  const violations: string[] = [];
  for (const rel of files) {
    const text = ctx.readText(rel);
    for (const { label, pattern, includePathPattern } of forbidden) {
      if (includePathPattern && !includePathPattern.test(rel)) continue;
      if (pattern.test(text)) violations.push(`${rel}: forbidden symbol ${label}`);
    }
  }
  return {
    id: "scan-forbidden-symbols",
    ok: violations.length === 0,
    violations,
    summary: `${files.length} files scanned for forbidden symbols`,
  };
}

export async function runPrivateBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];
  const git = (args: string[]) => spawnSync("git", args, { cwd: ctx.rootDir, encoding: "utf8", windowsHide: true });

  for (const privateRoot of [".harness-private", "harness", ".harness"]) {
    const res = git(["check-ignore", "--no-index", "-q", `${privateRoot}/__boundary_probe__`]);
    if (res.status !== 0) violations.push(`${privateRoot} is not ignored by git`);
  }
  const trackedForbidden = git(["ls-files", "--", ".harness-private", "harness", ".harness", "AGENTS.md"])
    .stdout.trim()
    .split(/\r?\n/u)
    .filter(Boolean);
  for (const p of trackedForbidden) violations.push(`forbidden tracked path: ${p}`);

  const sessionBranches = git(["branch", "--list", "sessions/*"])
    .stdout.trim()
    .split(/\r?\n/u)
    .map((e) => e.replace(/^\*\s*/u, "").trim())
    .filter(Boolean);
  for (const b of sessionBranches) violations.push(`forbidden session branch in public repo: ${b}`);

  const allowlist = loadGateAllowlist("check-private-boundary", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: ["privateContentMarkers"],
    report: false,
  });
  const markers = entryJoinedValues(allowlist.privateContentMarkers);
  for (const rel of ctx.allFiles) {
    if (
      rel === "AGENTS.md" ||
      rel === ".harness-private" ||
      rel.startsWith(".harness-private/") ||
      rel === "harness" ||
      rel.startsWith("harness/") ||
      rel === ".harness" ||
      rel.startsWith(".harness/") ||
      rel.startsWith(".codex/attachments/")
    ) {
      violations.push(`private path tracked in public repo: ${rel}`);
      continue;
    }
    if (/\.(?:png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz|tar|sqlite|db|exe|dll|node|so|dylib)$/iu.test(rel))
      continue;
    try {
      const text = ctx.readText(rel);
      for (const marker of markers) {
        if (text.includes(marker)) violations.push(`private content marker "${marker}" found in ${rel}`);
      }
    } catch {
      // ignore unreadable binary
    }
  }
  return {
    id: "check-private-boundary",
    ok: violations.length === 0,
    violations,
    summary: `${ctx.allFiles.length} tracked paths checked`,
  };
}

export function validateLocalLinks(root: string, docPath: string, content: string, violations: string[]): void {
  for (const match of content.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/gu)) {
    const rawTarget = match[1].replace(/^<|>$/gu, "");
    if (!rawTarget || rawTarget.startsWith("#") || /^[a-z][a-z\d+.-]*:/iu.test(rawTarget)) continue;
    let targetPath: string;
    try {
      targetPath = decodeURIComponent(rawTarget.split(/[?#]/u, 1)[0]);
    } catch {
      violations.push(`${docPath} has an invalid local link: ${rawTarget}`);
      continue;
    }
    if (!targetPath) continue;
    const resolvedTarget = path.resolve(
      root,
      path.dirname(docPath),
      targetPath.startsWith("/") ? `.${targetPath}` : targetPath,
    );
    if (!existsSync(resolvedTarget)) violations.push(`${docPath} links to missing path: ${rawTarget}`);
  }
}

export function validateReadmePrivateBoundary(readme: string, violations: string[]): void {
  if ((readme.match(/\.harness-private\//g) ?? []).length > 2) {
    violations.push("README.md has more private harness path mentions than the boundary warning permits");
  }
  if (/\.harness-private\/[\w.-]+/.test(readme)) {
    violations.push("README.md exposes a browsable private harness subpath");
  }
}

export async function runDocsReleaseMapCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const root = ctx.rootDir;
  const expectedDocs = ["docs-release/release-posture.md"];
  const requiredPhrases = [
    "Status taxonomy",
    "Shipped",
    "Foundation",
    "Planned",
    "M2.5 GUI/daemon foundation",
    "M3-M7",
  ];
  const riskyClaims = [
    { name: "signed installer", subject: /\bsigned\b[^.!?\n;|]*\binstallers?\b/i },
    { name: "notarized build", subject: /\b(notarized\b[^.!?\n;|]*\bbuilds?|notarization)\b/i },
    { name: "auto-update", subject: /\b(auto-?update|auto updater|automatic update)\b/i },
    { name: "cloud relay", subject: /\bcloud relay\b/i },
    { name: "GitHub Issues adapter", subject: /\bgithub issues\b[^.!?\n;|]*\badapter\b/i },
    { name: "Linear adapter", subject: /\blinear\b[^.!?\n;|]*\badapter\b/i },
    {
      name: "M4 external adapter",
      subject: /\b(m4\b[^.!?\n;|]*\bexternal adapters?|external adapters?\b[^.!?\n;|]*\bm4)\b/i,
    },
    { name: "M3 task hierarchy", subject: /\bm3\b[^.!?\n;|]*\b(task hierarchy|relation semantics)\b/i },
    { name: "M6 GUI product", subject: /\bm6\b[^.!?\n;|]*\b(gui product|full gui)\b/i },
    { name: "M7 release hardening", subject: /\bm7\b[^.!?\n;|]*\brelease hardening\b/i },
  ];
  const shippedClaim =
    /\b(shipped|available|implemented|complete|completed|ready|production-ready|supported|released)\b/i;
  const negativeOrFuture =
    /\b(no|not|never|without|unshipped|planned|future|later|requires|remain|remains|before|deferred|placeholder)\b/i;
  const violations: string[] = [];

  for (const docPath of expectedDocs) {
    if (!existsSync(path.join(root, docPath))) violations.push(`Missing expected docs-release page: ${docPath}`);
  }
  const postureRel = "docs-release/release-posture.md";
  if (existsSync(path.join(root, postureRel))) {
    const posture = ctx.readText(postureRel);
    for (const phrase of requiredPhrases) {
      if (!posture.includes(phrase)) violations.push(`${postureRel} is missing required phrase: ${phrase}`);
    }
  }
  const releaseDocs = ctx.listFiles(["docs-release"]).filter((f) => f.endsWith(".md"));
  for (const docPath of ["README.md", ...releaseDocs]) {
    if (!existsSync(path.join(root, docPath))) continue;
    const content = ctx.readText(docPath);
    if (/\/Users\/[^\s)`]+/u.test(content)) violations.push(`${docPath} exposes an absolute local path`);
    for (const sentence of content.split(/(?<=[.!?])\s+|\n+/u)) {
      if (!sentence.trim()) continue;
      if (!shippedClaim.test(sentence) || negativeOrFuture.test(sentence)) continue;
      for (const claim of riskyClaims) {
        if (claim.subject.test(sentence)) violations.push(`${docPath} may overclaim ${claim.name}: ${sentence.trim()}`);
      }
    }
    validateLocalLinks(root, docPath, content, violations);
  }
  for (const docPath of releaseDocs) {
    if (ctx.readText(docPath).includes(".harness-private/")) {
      violations.push(`${docPath} exposes private harness path`);
    }
  }
  if (existsSync(path.join(root, "README.md"))) {
    validateReadmePrivateBoundary(ctx.readText("README.md"), violations);
  }
  return {
    id: "check-docs-release-map",
    ok: violations.length === 0,
    violations,
    summary: `${1 + releaseDocs.length} release docs verified`,
  };
}

export async function runTestAndGateMetaCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];
  const testFileRe = /\.(test|spec)\.(?:mjs|js|ts)$/u;
  const scannableRe = /\.(?:cjs|cts|js|jsx|mjs|mts|ts|tsx)$/u;
  const regRe = /^\s*(?:test|describe|it)(?:\.\w+)*\s*\(/mu;
  const testFiles: string[] = [];
  const misnamed: string[] = [];
  for (const rel of ctx.listFiles(["packages", "tools"])) {
    if (!scannableRe.test(rel)) continue;
    if (testFileRe.test(path.posix.basename(rel))) {
      testFiles.push(rel);
    } else if (
      !isGuiVitestFile(rel) &&
      !(path.posix.dirname(rel) === "packages/gui/e2e" && rel.endsWith(".e2e.mjs")) &&
      regRe.test(ctx.readText(rel))
    ) {
      misnamed.push(rel);
    }
  }
  if (misnamed.length > 0) {
    violations.push(
      `test file name does not match the .test/.spec pattern (file registers tests but is never discovered): ${misnamed.sort().join(", ")}`,
    );
  }
  testFiles.sort();
  const manifest = deriveTestTierManifest(testFiles, (f: string) => ctx.readText(f));
  const tierVal = validateManifest(testFiles, manifest);
  violations.push(...tierVal.errors);

  const shards = checkIntegrationTestShards({
    repoRoot: ctx.rootDir,
    testFiles,
    testTierManifest: manifest,
  });
  violations.push(...shards.errors);

  const surface = checkGateSurface(ctx.rootDir);
  violations.push(...surface.findings);

  const invariants = checkGateManifestInvariants(ctx.rootDir);
  violations.push(...invariants.findings);

  return {
    id: "check-test-and-gate-meta",
    ok: violations.length === 0,
    violations,
    summary: `${testFiles.length} tests, ${invariants.counts.gates} manifest gates verified`,
  };
}

export async function runEslintSyntaxParityCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  // Runs lightweight AST syntax boundaries on packages/*/src in the single shared pass:
  // - detached void/statement .finally()
  // - guiMain/preload ipcMain.handle / ipcRenderer containment
  // - gui renderer date formatting containment (outside renderer/model/time.ts)
  // - Math.random() ban in packages/authorization/src
  const violations: string[] = [];
  const srcFiles = ctx
    .listFiles(["packages"])
    .filter((f) => /^packages\/[^/]+\/src\//u.test(f) && CODE_FILE_RE.test(f) && !f.endsWith(".d.ts"));
  for (const rel of srcFiles) {
    const text = ctx.readText(rel);
    const needFinally = text.includes(".finally");
    const needGui =
      rel.startsWith("packages/gui/src/") &&
      /(?:ipcMain|ipcRenderer|toLocale|DateTimeFormat|get(?:UTC)?(?:FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds))/u.test(
        text,
      );
    const needAuthMath = rel.startsWith("packages/authorization/src/") && text.includes("random");
    if (!needFinally && !needGui && !needAuthMath) continue;
    const sf = ctx.getSourceFile(rel);

    const visit = (node: ts.Node): void => {
      if (
        needFinally &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "finally"
      ) {
        const parent = node.parent;
        if (ts.isVoidExpression(parent) || ts.isExpressionStatement(parent)) {
          violations.push(
            `${rel}:${lineNumber(sf, node.getStart(sf))}: Discarding finally() can leak a rejected promise`,
          );
        }
      }
      if (needAuthMath && ts.isPropertyAccessExpression(node) && node.name.text === "random") {
        const obj = node.expression;
        if (
          (ts.isIdentifier(obj) && obj.text === "Math") ||
          (ts.isPropertyAccessExpression(obj) &&
            ts.isIdentifier(obj.expression) &&
            obj.expression.text === "globalThis" &&
            obj.name.text === "Math")
        ) {
          const lineIdx = lineNumber(sf, node.getStart(sf)) - 1;
          const prevLine = lineIdx > 0 ? (text.split(/\r?\n/u)[lineIdx - 1] ?? "") : "";
          if (/eslint-disable-next-line\s+no-restricted-properties\b/u.test(prevLine)) return;
          violations.push(
            `${rel}:${lineIdx + 1}: Use node:crypto CSPRNG instead of Math.random() in authorization source`,
          );
        }
      }
      if (needGui) {
        if (
          rel !== "packages/gui/src/main/ipc-handlers.ts" &&
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "ipcMain" &&
          node.name.text === "handle"
        ) {
          violations.push(
            `${rel}:${lineNumber(sf, node.getStart(sf))}: Register Harness IPC handlers only in packages/gui/src/main/ipc-handlers.ts`,
          );
        }
        if (
          rel !== "packages/gui/src/preload/electron-preload.ts" &&
          ts.isIdentifier(node) &&
          node.text === "ipcRenderer"
        ) {
          violations.push(
            `${rel}:${lineNumber(sf, node.getStart(sf))}: Use ipcRenderer only in packages/gui/src/preload/electron-preload.ts`,
          );
        }
        if (rel.startsWith("packages/gui/src/renderer/") && rel !== "packages/gui/src/renderer/model/time.ts") {
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            (/^toLocale(?:Date|Time)?String$/u.test(node.expression.name.text) ||
              /^get(?:UTC)?(?:FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)$/u.test(
                node.expression.name.text,
              ))
          ) {
            violations.push(
              `${rel}:${lineNumber(sf, node.getStart(sf))}: Format/derive renderer dates only in renderer/model/time.ts`,
            );
          }
          if (
            ts.isNewExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "Intl" &&
            node.expression.name.text === "DateTimeFormat"
          ) {
            violations.push(
              `${rel}:${lineNumber(sf, node.getStart(sf))}: Create date formatters only in renderer/model/time.ts`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return {
    id: "eslint-syntax-parity",
    ok: violations.length === 0,
    violations,
    summary: `${srcFiles.length} source files syntax-verified`,
  };
}
