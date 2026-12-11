import { readFileSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Windows command lines cannot carry CR/LF: CommandLineToArgvW treats them as
// delimiters even inside quotes. scripts/install-source.ps1 writes the real
// argument vector as UTF-8 JSON and points this bootstrap at the CLI entry.
// argv[1] must be that entry so packages/cli/src/index.ts treats the process
// as the CLI entrypoint.
const argFile = process.env.HA_NATIVE_ARGV_FILE;
const entry = process.env.HA_NATIVE_ENTRY;
if (!argFile || !entry) {
  console.error("ha native shim did not provide HA_NATIVE_ARGV_FILE and HA_NATIVE_ENTRY.");
  process.exit(1);
}

let args;
try {
  args = JSON.parse(readFileSync(argFile, "utf8"));
} finally {
  rmSync(argFile, { force: true });
}
delete process.env.HA_NATIVE_ARGV_FILE;
delete process.env.HA_NATIVE_ENTRY;
if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string")) {
  console.error("ha native shim argument file must be a JSON array of strings.");
  process.exit(1);
}

process.argv = [process.execPath, entry, ...args];
await import(pathToFileURL(entry).href);
