import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { annotateFalsePositive, readTelemetry, summarizeTelemetry } from "./failure-guidance.mjs";

function telemetryPath() {
  return process.env.HA_GATE_TELEMETRY_PATH
    ? path.resolve(process.env.HA_GATE_TELEMETRY_PATH)
    : path.resolve(import.meta.dirname, "../../.harness/gate-telemetry.jsonl");
}

function writeSummary() {
  const summary = summarizeTelemetry(readTelemetry(telemetryPath()), loadRegistry());
  console.log("gate_id | runs | hits | false_positives | last_hit | last_hit_run_id");
  for (const row of summary) {
    console.log(`${row.id} | ${row.runs} | ${row.hits} | ${row.falsePositives} | ${row.lastHitAt ?? "never"} | ${row.lastHitRunId ?? "-"}`);
  }
  const zeroHit = summary.filter((row) => row.hits === 0).map((row) => row.id);
  console.log(`zero_hit | ${zeroHit.length ? zeroHit.join(", ") : "none"}`);
}

function loadRegistry() {
  return JSON.parse(readFileSync(path.resolve(import.meta.dirname, "failure-guidance-registry.json"), "utf8"));
}

function markFalsePositive(runId) {
  const filePath = telemetryPath();
  const events = readTelemetry(filePath);
  annotateFalsePositive(filePath, runId, events);
  console.log(`marked false-positive: ${runId}`);
}

export function main(args = process.argv.slice(2)) {
  if (args[0] === "summary" && args.length === 1) {
    writeSummary();
    return 0;
  }
  if (args[0] === "mark-false-positive" && args[1]) {
    markFalsePositive(args[1]);
    return 0;
  }
  console.error("usage: node tools/gates/gate-telemetry.mjs summary | mark-false-positive <run-id>");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main();
