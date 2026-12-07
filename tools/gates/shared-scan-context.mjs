import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

let cachedTypeScript = null;
function loadTypeScript() {
  if (cachedTypeScript === null) {
    const require = createRequire(import.meta.url);
    cachedTypeScript = require("typescript");
  }
  return cachedTypeScript;
}

const activeContexts = [];
const SIMPLE_PATHSPEC = /^[A-Za-z0-9_./-]+$/u;

function normalizeRoot(rootDir) {
  return path.resolve(rootDir);
}

function normalizePath(filePath) {
  return path.resolve(filePath);
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function withinRoot(resolvedRoot, absPath) {
  return absPath === resolvedRoot || absPath.startsWith(`${resolvedRoot}${path.sep}`);
}

export function inferredScriptKind(filePath) {
  const ts = loadTypeScript();
  if (/\.tsx$/iu.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/iu.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/iu.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function pathspecMatcher(pathspecs) {
  const normalized = [];
  for (const spec of pathspecs) {
    if (typeof spec !== "string" || !SIMPLE_PATHSPEC.test(spec)) return null;
    const cleaned = spec.replaceAll("\\", "/").replace(/\/+$/u, "");
    if (cleaned === "." || cleaned === "") return () => true;
    normalized.push(cleaned);
  }
  return (file) => normalized.some((spec) => file === spec || file.startsWith(`${spec}/`));
}

/**
 * Shared in-process repository scan snapshot (worktree file list, UTF-8 file texts,
 * parsed TypeScript ASTs, ontology candidate scans, and kernel metadata snapshots).
 * Scoped strictly to `withSharedScanContext(...)` so standalone CLI calls stay stateless.
 */
export function openSharedScanContext(rootDir = process.cwd()) {
  const resolvedRoot = normalizeRoot(rootDir);
  let allFiles = null;
  const textCache = new Map();
  const astCache = new Map();
  const snapshotCache = new Map();
  let ontologyScanResult = null;
  let worktreeHits = 0;
  let worktreeMisses = 0;
  let textHits = 0;
  let textMisses = 0;
  let astHits = 0;
  let astMisses = 0;
  let ontologyScanHits = 0;
  let snapshotHits = 0;

  return {
    rootDir: resolvedRoot,
    worktreeFiles(pathspecs = [], loadAll) {
      let matcher = null;
      if (pathspecs.length > 0) {
        matcher = pathspecMatcher(pathspecs);
        if (!matcher) return null;
      }
      if (allFiles === null) {
        worktreeMisses += 1;
        allFiles = loadAll(resolvedRoot);
      } else {
        worktreeHits += 1;
      }
      return matcher ? allFiles.filter(matcher) : [...allFiles];
    },
    readTextSync(filePath) {
      const key = normalizePath(filePath);
      if (!withinRoot(resolvedRoot, key)) return readFileSync(key, "utf8");
      const cached = textCache.get(key);
      if (cached !== undefined) {
        textHits += 1;
        return cached;
      }
      textMisses += 1;
      const body = readFileSync(key, "utf8");
      textCache.set(key, body);
      return body;
    },
    async readText(filePath) {
      const key = normalizePath(filePath);
      if (!withinRoot(resolvedRoot, key)) return readFile(key, "utf8");
      const cached = textCache.get(key);
      if (cached !== undefined) {
        textHits += 1;
        return cached;
      }
      textMisses += 1;
      const body = await readFile(key, "utf8");
      textCache.set(key, body);
      return body;
    },
    sourceFile(filePath, text, scriptKind = inferredScriptKind(filePath)) {
      const ts = loadTypeScript();
      const absPath = path.isAbsolute(filePath)
        ? normalizePath(filePath)
        : normalizePath(path.join(resolvedRoot, filePath));
      if (!withinRoot(resolvedRoot, absPath)) {
        return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind);
      }
      const key = `${absPath}\0${scriptKind}`;
      const cached = astCache.get(key);
      if (cached && cached.text === text) {
        astHits += 1;
        return cached.sourceFile;
      }
      astMisses += 1;
      const displayName = path.isAbsolute(filePath)
        ? toPosix(path.relative(resolvedRoot, absPath))
        : filePath.replaceAll("\\", "/");
      const sourceFile = ts.createSourceFile(displayName, text, ts.ScriptTarget.Latest, true, scriptKind);
      astCache.set(key, { text, sourceFile });
      return sourceFile;
    },
    cachedOntologyScan(loader) {
      if (ontologyScanResult === null) {
        ontologyScanResult = loader();
      } else {
        ontologyScanHits += 1;
      }
      return ontologyScanResult;
    },
    cachedSnapshot(kind, loader) {
      if (snapshotCache.has(kind)) {
        snapshotHits += 1;
        return snapshotCache.get(kind);
      }
      const value = loader();
      snapshotCache.set(kind, value);
      return value;
    },
    stats() {
      return {
        filesListed: allFiles?.length ?? 0,
        worktreeHits,
        worktreeMisses,
        textEntries: textCache.size,
        textHits,
        textMisses,
        astEntries: astCache.size,
        astHits,
        astMisses,
        snapshots: snapshotCache.size,
        snapshotHits,
        ontologyScanCached: ontologyScanResult !== null,
        ontologyScanHits,
      };
    },
  };
}

export function activeSharedScanContext(rootDir = null) {
  const context = activeContexts.at(-1) ?? null;
  if (!context) return null;
  if (rootDir !== null && normalizeRoot(rootDir) !== context.rootDir) return null;
  return context;
}

export async function withSharedScanContext(rootDir, fn) {
  const context = openSharedScanContext(rootDir);
  activeContexts.push(context);
  try {
    return await fn(context);
  } finally {
    activeContexts.pop();
  }
}

export function readTextCachedSync(filePath) {
  const absPath = normalizePath(filePath);
  const context = activeSharedScanContext();
  if (context) return context.readTextSync(absPath);
  return readFileSync(absPath, "utf8");
}

export async function readTextCached(filePath) {
  const absPath = normalizePath(filePath);
  const context = activeSharedScanContext();
  if (context) return context.readText(absPath);
  return readFile(absPath, "utf8");
}

export function parseSharedSourceFile(filePath, text, scriptKind = inferredScriptKind(filePath)) {
  const context = activeSharedScanContext();
  if (context) return context.sourceFile(filePath, text, scriptKind);
  const ts = loadTypeScript();
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind);
}
