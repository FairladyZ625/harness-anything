import { createReadStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parentPort, workerData } from "node:worker_threads";

// Negative control for the pre-fix loader: retain every NDJSON line and materialize the
// pre-existing blob as a V8 string. A tight heap must abort this path.
const lines = [];
const reader = createInterface({
  input: createReadStream(workerData.ndjsonPath, { encoding: "utf8" }),
  crlfDelay: Number.POSITIVE_INFINITY,
});
for await (const line of reader) lines.push(line);
lines.push(readFileSync(workerData.blobPath).toString("latin1"));
parentPort.postMessage({ lines: lines.length, bytes: lines.reduce((sum, line) => sum + line.length, 0) });
