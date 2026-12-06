#!/usr/bin/env node
/**
 * Repository-wide and incremental Prettier gate.
 *
 * Until this existed, `prettier` was only reachable through the lint-staged pre-commit
 * hook, which formats just the files a contributor happened to stage. Files nobody
 * touched therefore drifted from prettier.config.mjs and stayed drifted: `main` had 71
 * unformatted source and test files when this gate landed.
 *
 * The range is the lint-staged range, widened to the whole tree. `tools/check-format.test.mjs`
 * asserts that parity, so adding a new extension to the hook without widening this gate
 * fails a test instead of silently leaving that extension ungated.
 *
 * `--end-of-line auto` is deliberate: `.gitattributes` keeps source convertible, so a
 * Windows (core.autocrlf=true) checkout holds CRLF bytes for the same clean content. The
 * formatting assertion is about layout, not about which newline the checkout wrote; judging
 * the checkout's line endings here would fail contributors for a conversion the repository
 * says is allowed. Prettier still reports genuinely unformatted content either way.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Same extensions as package.json `lint-staged`, across the whole tree instead of only staged paths.
export const FORMAT_GLOB = "**/*.{ts,tsx,js,mjs}";
const FORMAT_FILE = /\.(?:ts|tsx|js|mjs)$/u;
const ANSI_ESCAPE = /\u001B\[[0-?]*[ -/]*[@-~]/gu;

function stripAnsi(output) {
  return output.replace(ANSI_ESCAPE, "");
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

function hasFormatWarning(output, file) {
  const normalizedFile = file.replaceAll("\\", "/");
  return stripAnsi(output)
    .split(/\r?\n/u)
    .some((line) => line.startsWith("[warn] ") && line.slice(7).replaceAll("\\", "/") === normalizedFile);
}

function checkCommitBlobs(rootDir, prettierBin, blobs) {
  const dirty = [],
    errors = [];
  for (const { filePath, body } of blobs) {
    const result = spawnSync(
      process.execPath,
      [prettierBin, "--check", "--no-color", "--end-of-line", "auto", "--stdin-filepath", filePath],
      {
        cwd: rootDir,
        input: body,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
    );
    const output = stripAnsi(`${result.stdout?.toString("utf8") ?? ""}${result.stderr?.toString("utf8") ?? ""}`).trim();
    if (result.status === 1) dirty.push(`[warn] ${filePath}`);
    else if (result.status !== 0 || /^\[error\]/mu.test(output))
      errors.push(output || `Prettier could not check ${filePath}.`);
  }
  if (dirty.length)
    return {
      ok: false,
      status: 1,
      skipped: false,
      output: ["Checking formatting...", ...dirty, ...errors].join("\n"),
    };
  if (errors.length) return { ok: false, status: 2, skipped: false, output: errors.join("\n") };
  return {
    ok: true,
    status: 0,
    skipped: false,
    output: "Checking formatting...\nAll matched files use Prettier code style!",
  };
}

export function checkFormat({
  rootDir = process.cwd(),
  glob = FORMAT_GLOB,
  files,
  commit,
  prettierBin: suppliedPrettierBin,
} = {}) {
  const allowSkip = files !== undefined;
  const selectedFiles = files?.filter(
    (file) => FORMAT_FILE.test(file) && (commit || existsSync(path.join(rootDir, file))),
  );
  if (selectedFiles?.length === 0)
    return { ok: true, skipped: true, status: 0, output: "No existing JavaScript or TypeScript files to check." };
  let prettierBin = suppliedPrettierBin;
  if (prettierBin === undefined) {
    const anchors = allowSkip ? [path.join(rootDir, "package.json"), import.meta.url] : [import.meta.url];
    for (const anchor of anchors) {
      try {
        prettierBin = createRequire(anchor).resolve("prettier/bin/prettier.cjs");
        break;
      } catch (error) {
        if (error?.code !== "MODULE_NOT_FOUND" && error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
      }
    }
    if (prettierBin === undefined) {
      const output = "Local Prettier is unavailable.";
      return allowSkip
        ? { ok: true, skipped: true, status: 0, output: `Preflight skipped: ${output}` }
        : { ok: false, skipped: false, status: 2, output };
    }
  }
  if (commit && selectedFiles) {
    const cleanWorktree =
      selectedFiles.every((file) => existsSync(path.join(rootDir, file))) &&
      spawnSync("git", ["diff", "--quiet", commit, "--", ...selectedFiles], {
        cwd: rootDir,
        windowsHide: true,
      }).status === 0;
    if (!cleanWorktree) {
      const blobs = readCommitBlobs(rootDir, commit, selectedFiles);
      if (blobs === null)
        return { ok: false, skipped: false, status: 2, output: `Cannot read commit ${commit} for format preflight.` };
      if (blobs.length === 0)
        return { ok: true, skipped: true, status: 0, output: "No existing JavaScript or TypeScript files to check." };
      return checkCommitBlobs(rootDir, prettierBin, blobs);
    }
  }
  const result = spawnSync(
    process.execPath,
    [prettierBin, "--check", "--no-color", "--end-of-line", "auto", "--", ...(selectedFiles ?? [glob])],
    {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
    formatFailed =
      result.status === 1 || (result.status === 2 && selectedFiles?.some((file) => hasFormatWarning(output, file)));
  return {
    ok: result.status === 0,
    status: formatFailed ? 1 : result.status,
    skipped: false,
    output,
  };
}

function parseCliArgs(argv) {
  let commit, prettierBin, files;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--commit") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) return { error: "Format check failed: --commit requires a revision." };
      commit = next;
      index += 1;
    } else if (arg === "--prettier-bin") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) return { error: "Format check failed: --prettier-bin requires a path." };
      prettierBin = next;
      index += 1;
    } else if (arg === "--files") {
      files = argv.slice(index + 1);
      if (files.some((file) => file.startsWith("--")))
        return { error: "Format check failed: --files requires paths and does not accept additional flags." };
      break;
    } else if (arg.startsWith("--")) {
      return { error: `Format check failed: unknown option ${arg}.` };
    }
  }
  return { commit, prettierBin, files };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    process.exitCode = 2;
  } else {
    const { commit, prettierBin, files } = parsed,
      result = checkFormat({
        ...(commit === undefined ? {} : { commit }),
        ...(prettierBin === undefined ? {} : { prettierBin }),
        ...(files === undefined ? {} : { files }),
      });
    if (result.skipped) console.warn(result.output);
    else if (result.ok)
      console.log(`Format check passed (${files ? `${files.length} changed file(s)` : FORMAT_GLOB}).`);
    else if (result.status === 1) {
      if (result.output) console.error(result.output);
      const targets = files?.length
        ? files.map((file) => `"${file.replaceAll('"', '\\"')}"`).join(" ")
        : `"${FORMAT_GLOB}"`;
      console.error(
        `Format check failed [FORMAT_CHECK_FAILED]: run \`npx prettier --write ${targets}\` and commit the result.`,
      );
      process.exitCode = 1;
    } else {
      console.error(result.output || "Format checker could not run.");
      process.exitCode = 2;
    }
  }
}
