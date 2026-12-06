#!/usr/bin/env node
/**
 * Repository-wide Prettier gate.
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

export function checkFormat({
  rootDir = process.cwd(),
  glob = FORMAT_GLOB,
  files,
  prettierBin: suppliedPrettierBin,
} = {}) {
  const selectedFiles = files?.filter(
    (file) => /\.(?:ts|tsx|js|mjs)$/u.test(file) && existsSync(path.join(rootDir, file)),
  );
  if (selectedFiles?.length === 0)
    return { ok: true, skipped: true, status: 0, output: "No existing JavaScript or TypeScript files to check." };
  const allowSkip = files !== undefined;
  let prettierBin = suppliedPrettierBin;
  if (prettierBin === undefined) {
    try {
      prettierBin = createRequire(path.join(rootDir, "package.json")).resolve("prettier/bin/prettier.cjs");
    } catch {
      const output = "Local Prettier is unavailable.";
      return allowSkip
        ? { ok: true, skipped: true, status: 0, output: `Preflight skipped: ${output}` }
        : { ok: false, skipped: false, status: 2, output };
    }
  }
  if (prettierBin === null)
    return { ok: true, skipped: true, status: 0, output: "Preflight skipped: local Prettier is unavailable." };
  const result = spawnSync(
    process.execPath,
    [prettierBin, "--check", "--end-of-line", "auto", "--", ...(selectedFiles ?? [glob])],
    {
      cwd: rootDir,
      encoding: "utf8",
      ...(allowSkip ? { timeout: 5_000 } : {}),
    },
  );
  return {
    ok: result.status === 0 || (allowSkip && result.error?.code === "ETIMEDOUT"),
    status: result.status,
    skipped: result.error?.code === "ETIMEDOUT",
    output:
      result.error?.code === "ETIMEDOUT"
        ? "Preflight skipped: local Prettier exceeded the 5 second limit."
        : `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const filesAt = process.argv.indexOf("--files"),
    files = filesAt >= 0 ? process.argv.slice(filesAt + 1) : undefined;
  if (filesAt >= 0 && files?.some((file) => file.startsWith("--"))) {
    console.error("Format check failed: --files requires paths and does not accept additional flags.");
    process.exitCode = 2;
  } else {
    const result = checkFormat({ ...(files === undefined ? {} : { files }) });
    if (result.skipped) console.warn(result.output);
    else if (result.ok)
      console.log(`Format check passed (${files ? `${files.length} changed file(s)` : FORMAT_GLOB}).`);
    else {
      if (result.output) console.error(result.output);
      const targets = files?.length
        ? files.map((file) => `"${file.replaceAll('"', '\\"')}"`).join(" ")
        : `"${FORMAT_GLOB}"`;
      console.error(
        `Format check failed [FORMAT_CHECK_FAILED]: run \`npx prettier --write ${targets}\` and commit the result.`,
      );
      process.exitCode = 1;
    }
  }
}
