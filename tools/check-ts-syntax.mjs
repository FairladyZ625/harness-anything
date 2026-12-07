#!/usr/bin/env node
/**
 * Fast incremental TypeScript syntax and grammar checker for `ha task submit` preflight.
 *
 * Why this exists alongside full `tsc -b` in CI:
 * Prettier only formats layout, and full workspace `tsc -b` takes 15-30s and requires a
 * complete workspace dependency tree. A single syntax/grammar slip such as `TS1308`
 * (`await` inside a non-async callback) or an unmatched delimiter otherwise costs a full
 * CI round-trip.
 *
 * Why an in-memory `noLib: true, noResolve: true` TypeScript program instead of
 * `ts.transpileModule`:
 * 1. TypeScript 5.9 emits `TS1308` (`checkAwaitGrammar`), `TS18037` (`await` in class
 *    `static {}`), `TS1163` (`yield` outside generator), and `TS1113` (duplicate `default:`)
 *    lazily inside the checker rather than in `transpileModule` / `getSyntacticDiagnostics`.
 * 2. `ts.transpileModule` throws `Debug Failure. Output generation failed` on `.d.ts` files.
 * Running `getSyntacticDiagnostics` plus grammar-range `getSemanticDiagnostics` on an
 * in-memory `noLib`/`noResolve` program checks changed `.ts`/`.tsx` blobs in ~100-300ms
 * with zero temporary files and zero module-resolution false positives.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TS_SYNTAX_GLOB = "**/*.{ts,tsx}";
const TS_SYNTAX_FILE = /\.(?:ts|tsx|mts|cts)$/u;
const IGNORED_WALK_DIRS = new Set([".git", "node_modules", "dist", "dist-electron", "build", "out", "coverage"]);

// Type-level semantic diagnostics that happen to share 1xxx error numbers in TypeScript:
// TS1117: duplicate object-literal property (legal in ES2015+ and false-positives on unresolved spreads)
// TS1355: `as const` assertion check against unresolved expression types
// TS1360: `satisfies` check against unresolved imported types
const NON_SYNTAX_1XXX_CODES = new Set([1117, 1355, 1360]);
const EXTRA_GRAMMAR_CODES = new Set([2523, 2524]);

function matchesGrammarDiagnosticCode(code) {
  if (code >= 1000 && code < 2000) return !NON_SYNTAX_1XXX_CODES.has(code);
  if (code >= 17000 && code < 19000) return true;
  return EXTRA_GRAMMAR_CODES.has(code);
}

function toPosixPath(filePath) {
  return filePath.replaceAll("\\", "/");
}

function readCommitBlobs(rootDir, commit, candidates) {
  const tree = spawnSync("git", ["ls-tree", "-z", commit, "--", ...candidates], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (tree.status !== 0) return null;
  const entries = [];
  for (const record of tree.stdout.split("\0")) {
    if (!record) continue;
    const tabAt = record.indexOf("\t");
    if (tabAt < 0) continue;
    const [, type, oid] = record.slice(0, tabAt).split(" "),
      filePath = record.slice(tabAt + 1);
    if (type === "blob" && oid && filePath) entries.push({ oid, filePath });
  }
  if (entries.length === 0) return [];
  const batch = spawnSync("git", ["cat-file", "--batch"], {
    cwd: rootDir,
    input: Buffer.from(`${entries.map((entry) => entry.oid).join("\n")}\n`, "utf8"),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (batch.status !== 0) return null;
  const blobs = [];
  let offset = 0;
  for (const { filePath } of entries) {
    const headerEnd = batch.stdout.indexOf(0x0a, offset);
    if (headerEnd < 0) return null;
    const size = Number(batch.stdout.subarray(offset, headerEnd).toString("utf8").split(" ")[2]),
      bodyStart = headerEnd + 1,
      bodyEnd = bodyStart + size;
    blobs.push({ filePath, body: batch.stdout.subarray(bodyStart, bodyEnd) });
    offset = bodyEnd + 1;
  }
  return blobs;
}

function readCommitChangedFiles(rootDir, commit) {
  const diff = spawnSync(
    "git",
    ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--diff-filter=ACMR", commit],
    {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  );
  if (diff.status !== 0) return null;
  return [...new Set(diff.stdout.split("\0").filter(Boolean))];
}

function gitNullPaths(rootDir, args) {
  const result = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.split("\0").filter(Boolean) : null;
}

function resolveChangedFiles(rootDir, changedBase) {
  let base = changedBase;
  if (base === null) {
    const hasOriginMain =
      spawnSync("git", ["rev-parse", "--verify", "--quiet", "origin/main"], {
        cwd: rootDir,
        windowsHide: true,
      }).status === 0;
    base = hasOriginMain ? "origin/main" : "HEAD";
  }
  const committed = gitNullPaths(rootDir, ["diff", "--no-renames", "--name-only", "-z", base, "--"]),
    staged = gitNullPaths(rootDir, ["diff", "--no-renames", "--name-only", "-z", "--cached", "--"]),
    unstaged = gitNullPaths(rootDir, ["diff", "--no-renames", "--name-only", "-z", "--"]),
    untracked = gitNullPaths(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if ([committed, staged, unstaged, untracked].some((list) => list === null)) return null;
  return [...new Set([...committed, ...staged, ...unstaged, ...untracked])].sort();
}

function walkPlainTreeFiles(rootDir) {
  const ignoredPrefixes = existsSync(path.join(rootDir, ".gitignore"))
    ? readFileSync(path.join(rootDir, ".gitignore"), "utf8")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"))
        .map((line) => line.replace(/^\//u, "").replace(/\/+$/u, ""))
    : [];
  const results = [];
  const visit = (dir, relPrefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_WALK_DIRS.has(entry.name) || ignoredPrefixes.includes(relPath)) continue;
        visit(path.join(dir, entry.name), relPath);
      } else if (entry.isFile() && TS_SYNTAX_FILE.test(entry.name)) {
        results.push(relPath);
      }
    }
  };
  visit(rootDir, "");
  return results.sort();
}

function resolveAllTreeFiles(rootDir) {
  const trackedAndUntracked = gitNullPaths(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (trackedAndUntracked !== null) return [...new Set(trackedAndUntracked)];
  return walkPlainTreeFiles(rootDir);
}

function loadTypeScript(rootDir, allowSkip, suppliedTypeScriptLib) {
  let resolvedPath = suppliedTypeScriptLib;
  if (resolvedPath === undefined) {
    const anchors = allowSkip ? [path.join(rootDir, "package.json"), import.meta.url] : [import.meta.url];
    for (const anchor of anchors) {
      try {
        resolvedPath = createRequire(anchor).resolve("typescript");
        break;
      } catch (error) {
        if (
          error?.code !== "MODULE_NOT_FOUND" &&
          error?.code !== "ERR_MODULE_NOT_FOUND" &&
          error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED"
        )
          throw error;
      }
    }
    if (resolvedPath === undefined) return null;
  }
  const loaded = createRequire(import.meta.url)(resolvedPath);
  return loaded?.default ?? loaded;
}

function diagnoseBlobs(ts, blobs) {
  const sourceFiles = new Map();
  for (const { filePath, body } of blobs) {
    const normalizedPath = toPosixPath(filePath),
      text = typeof body === "string" ? body : body.toString("utf8"),
      scriptKind = normalizedPath.endsWith(".tsx")
        ? ts.ScriptKind.TSX
        : normalizedPath.endsWith(".cts")
          ? ts.ScriptKind.CTS
          : normalizedPath.endsWith(".mts")
            ? ts.ScriptKind.MTS
            : ts.ScriptKind.TS;
    sourceFiles.set(
      normalizedPath,
      ts.createSourceFile(normalizedPath, text, ts.ScriptTarget.ESNext, true, scriptKind),
    );
  }
  const options = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleDetection: ts.ModuleDetectionKind.Force,
    jsx: ts.JsxEmit.ReactJSX,
    allowImportingTsExtensions: true,
    noLib: true,
    noResolve: true,
    skipLibCheck: true,
  };
  const host = {
    getSourceFile: (fileName) => sourceFiles.get(fileName),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "",
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (fileName) => sourceFiles.has(fileName),
    readFile: () => undefined,
  };
  const program = ts.createProgram([...sourceFiles.keys()], options, host);
  const findings = [];
  for (const [fileName, sourceFile] of sourceFiles) {
    const syntactic = program.getSyntacticDiagnostics(sourceFile),
      semantic = program
        .getSemanticDiagnostics(sourceFile)
        .filter((diagnostic) => matchesGrammarDiagnosticCode(diagnostic.code));
    const seen = new Set();
    for (const diagnostic of [...syntactic, ...semantic]) {
      const key = `${diagnostic.code}:${diagnostic.start ?? 0}:${diagnostic.length ?? 0}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const file = diagnostic.file ?? sourceFile,
        point =
          diagnostic.start === undefined
            ? { line: 0, character: 0 }
            : file.getLineAndCharacterOfPosition(diagnostic.start),
        message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
      findings.push(`${fileName}:${point.line + 1}:${point.character + 1} - error TS${diagnostic.code}: ${message}`);
    }
  }
  return findings;
}

export function checkTsSyntax({
  rootDir = process.cwd(),
  files,
  commit,
  changed,
  typescriptLib: suppliedTypeScriptLib,
} = {}) {
  const allowSkip = files !== undefined || changed !== undefined;
  let candidateFiles = files;
  if (changed !== undefined) {
    const resolved = resolveChangedFiles(rootDir, changed);
    if (resolved === null) {
      const label = changed ?? "origin/main (or HEAD)";
      return {
        ok: false,
        skipped: false,
        status: 2,
        output: `Cannot read changed paths against ${label} for TypeScript syntax check.`,
      };
    }
    candidateFiles = resolved;
  } else if (commit !== undefined && candidateFiles === undefined) {
    const commitFiles = readCommitChangedFiles(rootDir, commit);
    if (commitFiles === null)
      return {
        ok: false,
        skipped: false,
        status: 2,
        output: `Cannot read commit ${commit} for TypeScript syntax preflight.`,
      };
    candidateFiles = commitFiles;
  } else if (candidateFiles === undefined) {
    candidateFiles = resolveAllTreeFiles(rootDir);
  }

  const selectedFiles = candidateFiles
    .map(toPosixPath)
    .filter((file) => TS_SYNTAX_FILE.test(file) && (commit !== undefined || existsSync(path.join(rootDir, file))));
  if (selectedFiles.length === 0)
    return { ok: true, skipped: true, status: 0, output: "No existing TypeScript files to check." };

  const ts = loadTypeScript(rootDir, allowSkip, suppliedTypeScriptLib);
  if (ts === null) {
    const output = "Local TypeScript is unavailable.";
    return allowSkip
      ? { ok: true, skipped: true, status: 0, output: `Preflight skipped: ${output}` }
      : { ok: false, skipped: false, status: 2, output };
  }

  let blobs;
  if (commit !== undefined) {
    blobs = readCommitBlobs(rootDir, commit, selectedFiles);
    if (blobs === null)
      return {
        ok: false,
        skipped: false,
        status: 2,
        output: `Cannot read commit ${commit} for TypeScript syntax preflight.`,
      };
    if (blobs.length === 0)
      return { ok: true, skipped: true, status: 0, output: "No existing TypeScript files to check." };
  } else {
    blobs = selectedFiles.map((filePath) => ({
      filePath,
      body: readFileSync(path.join(rootDir, filePath)),
    }));
  }

  const findings = diagnoseBlobs(ts, blobs);
  if (findings.length > 0) {
    return {
      ok: false,
      skipped: false,
      status: 1,
      checkedCount: blobs.length,
      output: findings.join("\n"),
    };
  }
  return {
    ok: true,
    skipped: false,
    status: 0,
    checkedCount: blobs.length,
    output: `TypeScript syntax check passed (${blobs.length} file(s)).`,
  };
}

function parseCliArgs(argv) {
  let commit, typescriptLib, files, changed;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--commit") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--"))
        return { error: "TypeScript syntax check failed: --commit requires a revision." };
      commit = next;
      index += 1;
    } else if (arg === "--changed") {
      const next = argv[index + 1];
      if (next && !next.startsWith("--")) {
        changed = next;
        index += 1;
      } else {
        changed = null;
      }
    } else if (arg === "--typescript-lib") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--"))
        return { error: "TypeScript syntax check failed: --typescript-lib requires a module path." };
      typescriptLib = next;
      index += 1;
    } else if (arg === "--files") {
      files = argv.slice(index + 1);
      if (files.length === 0 || files.some((file) => file.startsWith("--")))
        return {
          error: "TypeScript syntax check failed: --files requires paths and does not accept additional flags.",
        };
      break;
    } else if (arg.startsWith("--")) {
      return { error: `TypeScript syntax check failed: unknown option ${arg}.` };
    } else {
      return { error: `TypeScript syntax check failed: unexpected positional argument ${arg}.` };
    }
  }
  if (changed !== undefined && (commit !== undefined || files !== undefined)) {
    return { error: "TypeScript syntax check failed: --changed cannot be combined with --commit or --files." };
  }
  return { commit, typescriptLib, files, changed };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    process.exitCode = 2;
  } else {
    const { commit, typescriptLib, files, changed } = parsed,
      result = checkTsSyntax({
        ...(commit === undefined ? {} : { commit }),
        ...(typescriptLib === undefined ? {} : { typescriptLib }),
        ...(files === undefined ? {} : { files }),
        ...(changed === undefined ? {} : { changed }),
      });
    if (result.skipped) {
      // Only emit stderr warning when skipping due to unavailable TypeScript; empty file
      // selection in --changed / --commit / --files mode exits 0 quietly without polluting
      // submit preflight warnings.
      if (result.output.startsWith("Preflight skipped:")) console.warn(result.output);
      else console.log(result.output);
    } else if (result.ok) {
      const scope =
        files !== undefined || changed !== undefined || commit !== undefined
          ? `${result.checkedCount} changed file(s)`
          : TS_SYNTAX_GLOB;
      console.log(`TypeScript syntax check passed (${scope}).`);
    } else if (result.status === 1) {
      if (result.output) console.error(result.output);
      console.error(
        "TypeScript syntax check failed [TS_SYNTAX_CHECK_FAILED]: fix the TypeScript syntax error(s) above and commit the result.",
      );
      process.exitCode = 1;
    } else {
      console.error(result.output || "TypeScript syntax checker could not run.");
      process.exitCode = 2;
    }
  }
}
