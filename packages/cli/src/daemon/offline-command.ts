import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { daemonServeEntry } from "./client.ts";

export function runOfflineCommandThroughDaemonBin(
  argv: readonly string[],
  emit: (receipt: Record<string, unknown>, json: boolean) => void,
): number {
  const json = argv.includes("--json"),
    distEntry = daemonServeEntry(),
    entry = existsSync(distEntry) ? distEntry : path.resolve(path.dirname(distEntry), "../src/daemon-host/bin.ts"),
    result = spawnSync(process.execPath, [entry, "offline", ...argv, ...(json ? [] : ["--json"])], {
      encoding: "utf8",
      env: process.env,
      ...(argv.includes("--url-stdin") ? { stdio: ["inherit", "pipe", "pipe"] as const } : {}),
      // Offline receipts scale with the ledger: a conversion plan maps every source event and an
      // events tail returns every event, so the default 1 MiB buffer aborts real repositories.
      maxBuffer: Number.POSITIVE_INFINITY,
      windowsHide: true,
    });
  if (result.error) throw result.error;
  const output = result.stdout.trim();
  if (!output)
    throw new Error(result.stderr.trim() || `offline daemon host exited with ${result.status ?? "no status"}`);
  const receipt = JSON.parse(output) as Record<string, unknown>;
  if (!json && argv[0] === "events" && argv[1] === "tail" && Array.isArray(receipt.events))
    for (const event of receipt.events) console.log(JSON.stringify(event));
  else emit(receipt, json);
  return result.status ?? 1;
}
