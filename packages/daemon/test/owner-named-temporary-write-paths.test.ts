// harness-test-tier: fast
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packagesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : entry.name.endsWith(".ts") ? [full] : [];
  });
}

function relative(file: string): string {
  return path.relative(packagesRoot, file).split(path.sep).join("/");
}

// A temporary whose name carries the writer's pid is reclaimed by nobody else. Inside one
// machine that only costs a leak; across machines the pid is a different process entirely, so
// the reclaim is either a no-op or a deletion of a file someone else is still writing.
// task_f821cb831f535a13d8cc857c3c judged every construction below one at a time and recorded
// the directory it lands in, its readers, and its disposition in the task package's
// artifacts/temp-write-path-inventory.md. A construction that is not on this list has not been
// judged, which is what the exact comparison is here to say.
test("a temporary named after its writer exists only where it was judged", () => {
  const pidTemplate = /`[^`]*\$\{process\.pid\}[^`]*`/gu,
    namesATemporary = /\.tmp|\.ha-(?:settle|visible)-/u;
  const offenders = ["daemon/src", "kernel/src", "preset/src", "storage/src"]
    .flatMap((root) =>
      sourceFiles(path.join(packagesRoot, root)).flatMap((file) =>
        (readFileSync(file, "utf8").match(pidTemplate) ?? [])
          .filter((value) => namesATemporary.test(value))
          .map((value) => `${relative(file)}: ${value}`),
      ),
    )
    .sort();
  assert.deepEqual(offenders, [
    "daemon/src/daemon-host/agent-runtime-instance-storage.ts: `${target}.${process.pid}.tmp`",
    "daemon/src/daemon-host/agent-runtime-instance-storage.ts: `${target}.${process.pid}.tmp`",
    "daemon/src/daemon-host/agent-runtime-instance-store.ts: `${target}.${process.pid}.tmp`",
    "daemon/src/daemon-host/fleet-edge-content.ts: `${target}.${process.pid}.tmp`",
    "daemon/src/daemon-host/skill-eval-production.ts: `${target}.${process.pid}.tmp`",
    "daemon/src/runtime-engine/runtime-provider-health.ts: `${target}.${process.pid}.tmp`",
    "kernel/src/daemon/registry.ts: `${registryPath}.${process.pid}.${Date.now()}.tmp`",
    "kernel/src/local/local-layout-file-system.ts: `${entry.path}.${process.pid}.tmp`",
    "storage/src/durable-file.ts: `${file}.${process.pid}.${randomUUID()}.tmp`",
    "storage/src/projection/rebuildable-task-projection-database.ts: `${projectionPath}.${process.pid}.${randomUUID()}.tmp`",
    "storage/src/store/local-version-control-system.ts: `.ha-visible-${process.pid}-${index}`",
  ]);
});

// Reclaiming by pid liveness answers "is this owner still running" against the local process
// table. A write path whose temporary can reach a second machine cannot ask that question:
// harness/ is its own git repository and does not ignore *.tmp, so a leftover there travels.
// The conflict-preservation caller and its durable port reach a repository worktree,
// so neither may probe a pid.
test("a write path that reaches a repository worktree mounts no pid-liveness reclaim", () => {
  const preserveConflict = readFileSync(
    path.join(packagesRoot, "storage/src/store/local-version-control-system.ts"),
    "utf8",
  )
    .split("function preserveConflict(")[1]
    ?.split("\nfunction ")[0];
  assert.ok(preserveConflict, "preserveConflict must still be a top-level function in the store");
  assert.equal(preserveConflict.includes("durableWrite"), false);
  assert.equal(preserveConflict.includes("sweepStaleSettlementMarkers"), false);
  assert.equal(preserveConflict.includes("processMayBeAlive"), false);
  const durableFile = readFileSync(path.join(packagesRoot, "storage/src/durable-file.ts"), "utf8");
  assert.equal(durableFile.includes("process.kill"), false);
  assert.equal(durableFile.includes("sweepStaleSettlementMarkers"), false);
  assert.equal(durableFile.includes("processMayBeAlive"), false);
  // The mirror's cross-process lock (and its pid probe) retired with the old pull machinery
  // (dec_9284BD61): the replica generation is installed atomically and needs no stale-round
  // reclaim, so nothing in the mirror may probe a pid at all.
  const mirror = readFileSync(path.join(packagesRoot, "daemon/src/daemon-host/fleet-edge-mirror.ts"), "utf8");
  const probing = mirror
    .split(/\nfunction |\nasync function /u)
    .filter((body) => body.includes("process.kill("))
    .map((body) => body.slice(0, body.indexOf("(")));
  assert.deepEqual(probing, []);
});
