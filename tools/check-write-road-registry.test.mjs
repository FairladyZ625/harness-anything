// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { findWriteRoadRegistryViolations } from "./check-write-road-registry.mjs";

test("write-road registry accepts exact daemon, event-store, projection, and bootstrap roads", () =>
  withFixture((root) => {
    assert.deepEqual(findWriteRoadRegistryViolations(root), []);
  }));

test("write-road registry rejects an undeclared physical write sink", () =>
  withFixture((root) => {
    write(
      root,
      "packages/application/src/local-fallback.ts",
      `import { writeFileSync } from "node:fs";\nwriteFileSync(target, body);\n`,
    );
    assert.match(findWriteRoadRegistryViolations(root).join("\n"), /physical write sink is not declared/u);
  }));

// dec_FCD38D503B0C0752B83A417246: the node-local health file has one declared owner.
test("write-road registry rejects a second path writing the provider health file", () =>
  withFixture((root) => {
    write(
      root,
      "packages/daemon/src/provider-health-copy.ts",
      `import { writeFileSync } from "node:fs";\nwriteFileSync("runtime-provider-health.json", body);\n`,
    );
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /provider-health-copy\.ts: physical write sink is not declared/u,
    );
  }));

test("write-road registry rejects an undeclared promise-based write sink", () =>
  withFixture((root) => {
    write(
      root,
      "packages/daemon/src/async-log.ts",
      `import { appendFile } from "node:fs/promises";\nawait appendFile(target, body);\n`,
    );
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /async-log\.ts: physical write sink is not declared/u,
    );
  }));

// dec_9284BD6119D453EEECEED62450: replacement replication modules remain declared physical sinks.
test("write-road registry rejects an unregistered replication receiver", () =>
  withFixture((root) => {
    write(
      root,
      "packages/daemon/src/daemon-host/fleet/walreceiver.ts",
      'import { open } from "node:fs/promises";\nawait open(target, "wx");\n',
    );
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /walreceiver\.ts: physical write sink is not declared/u,
    );
  }));

// dec_D90F19C8AAAF39747F8F0D6698 CH6/CH12: PG and fleet share one tree writer;
// only the receiving edge imports a portable seed into its existing SQLite replica.
for (const sink of [
  "packages/storage/src/canonical-tree-materialization.ts",
  "packages/storage/src/fleet-replica-seed.ts",
]) {
  test(`write-road registry requires the shared PG/fleet sink ${sink}`, () =>
    withFixture((root) => {
      write(root, sink, 'import { writeFileSync } from "node:fs"; writeFileSync(target, body);\n');
      assert.match(findWriteRoadRegistryViolations(root).join("\n"), /physical write sink is not declared/u);
      const file = path.join(root, "tools/write-road-registry.json");
      const registry = JSON.parse(readFileSync(file, "utf8"));
      registry.physicalWriteFiles.push(sink);
      writeFileSync(file, JSON.stringify(registry));
      assert.deepEqual(findWriteRoadRegistryViolations(root), []);
      write(root, sink, "export {};\n");
      assert.match(findWriteRoadRegistryViolations(root).join("\n"), /stale physicalWriteFiles/u);
    }));
}

test("write-road registry binds the workspace admission lock to RepoCell", () =>
  withFixture((root) => {
    const file = path.join(root, "tools/write-road-registry.json"),
      registry = JSON.parse(readFileSync(file, "utf8"));
    registry.physicalWriteFiles = [];
    writeFileSync(file, JSON.stringify(registry));
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /repo-cell\.ts: physical write sink is not declared/u,
    );
  }));

test("write-road registry classifies sqlite read-only by construction site, not by file", () =>
  withFixture((root) => {
    write(
      root,
      "packages/storage/src/projection/mixed-projection.ts",
      [
        'import { DatabaseSync } from "node:sqlite";',
        'export function readTruth(path) { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare("SELECT 1").all(); } finally { db.close(); } }',
        'export function writeTruth(path) { const db = new DatabaseSync(path); try { db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER)"); } finally { db.close(); } }',
        "",
      ].join("\n"),
    );
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /mixed-projection\.ts: physical write sink is not declared/u,
    );
  }));

// dec_D90F19C8AAAF39747F8F0D6698: scoped PG text reads preserve the SQLite FTS contract.
test("PG scratch FTS construction must remain registered even though it is fileless", () =>
  withFixture((root) => {
    const sink = "packages/storage/src/pg/pg-text-search.ts";
    write(root, sink, 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(":memory:");\n');
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /pg-text-search\.ts: physical write sink is not declared/u,
    );
    const file = path.join(root, "tools/write-road-registry.json");
    const registry = JSON.parse(readFileSync(file, "utf8"));
    registry.physicalWriteFiles.push(sink);
    writeFileSync(file, JSON.stringify(registry));
    assert.deepEqual(findWriteRoadRegistryViolations(root), []);
    write(root, sink, "export {};\n");
    assert.match(findWriteRoadRegistryViolations(root).join("\n"), /pg-text-search\.ts: stale physicalWriteFiles/u);
  }));

test("write-road registry does not flag a file whose sqlite sites are all read-only", () =>
  withFixture((root) => {
    write(
      root,
      "packages/storage/src/projection/read-only-projection.ts",
      [
        'import { DatabaseSync } from "node:sqlite";',
        'export function readTruth(path) { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare("SELECT 1").all(); } finally { db.close(); } }',
        'export function readOther(other) { const db = new DatabaseSync(other, { readOnly: true }); return db.prepare("SELECT 2").all(); }',
        "",
      ].join("\n"),
    );
    assert.doesNotMatch(findWriteRoadRegistryViolations(root).join("\n"), /read-only-projection\.ts/u);
  }));

// dec_4190D5EA63D9DD208CE946F133: command input staging replaces the shell adapter's sink.
test("command witness staging replaces the retired adapter physical-write registration", () =>
  withFixture((root) => {
    const oldPath = "packages/daemon/src/daemon-host/repo-cell-witness-adapters.ts";
    const newPath = "packages/daemon/src/daemon-host/repo-cell-command-witness.ts";
    write(root, oldPath, "export {};\n");
    write(root, newPath, 'import { mkdirSync } from "node:fs"; mkdirSync("frozen-input");\n');
    const file = path.join(root, "tools/write-road-registry.json");
    const registry = JSON.parse(readFileSync(file, "utf8"));
    registry.physicalWriteFiles.push(oldPath);
    writeFileSync(file, JSON.stringify(registry));
    const before = findWriteRoadRegistryViolations(root).join("\n");
    assert.match(before, /repo-cell-witness-adapters\.ts: stale physicalWriteFiles/u);
    assert.match(before, /repo-cell-command-witness\.ts: physical write sink is not declared/u);
    registry.physicalWriteFiles[registry.physicalWriteFiles.indexOf(oldPath)] = newPath;
    writeFileSync(file, JSON.stringify(registry));
    assert.deepEqual(findWriteRoadRegistryViolations(root), []);
    write(root, newPath, "export {};\n");
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /repo-cell-command-witness\.ts: stale physicalWriteFiles/u,
    );
  }));

test("write-road registry rejects stale legacy rows", () =>
  withFixture((root) => {
    const file = path.join(root, "tools/write-road-registry.json"),
      registry = JSON.parse(readFileSync(file, "utf8"));
    registry.rows.push({ id: "write-coordinator.runtime-substrate", actions: [], evidence: [] });
    writeFileSync(file, JSON.stringify(registry));
    assert.match(findWriteRoadRegistryViolations(root).join("\n"), /stale or unknown row write-coordinator/u);
  }));

for (const [label, mutate, expected] of [
  ["missing row", (registry) => registry.rows.shift(), /must occur exactly once/u],
  ["duplicate row", (registry) => registry.rows.push(registry.rows[0]), /must occur exactly once/u],
  ["wrong action", (registry) => (registry.rows[0].actions[0] = "task-unknown"), /actions must equal/u],
  ["omitted action", (registry) => registry.rows[0].actions.pop(), /actions must equal/u],
  ["reordered actions", (registry) => registry.rows[0].actions.reverse(), /actions must equal/u],
  ["wrong authority", (registry) => (registry.rows[0].authority = "other.ts"), /authority\/store\/leasePolicy/u],
  ["wrong store", (registry) => (registry.rows[0].store = "other.ts"), /authority\/store\/leasePolicy/u],
  ["wrong lease policy", (registry) => (registry.rows[0].leasePolicy = "none"), /authority\/store\/leasePolicy/u],
  ["empty evidence", (registry) => (registry.rows[0].evidence = []), /evidence must be non-empty/u],
  ["missing evidence path", (registry) => (registry.rows[0].evidence = ["missing.ts"]), /missing evidence/u],
  ["stale physical sink", (registry) => registry.physicalWriteFiles.push("missing.ts"), /stale physicalWriteFiles/u],
]) {
  test(`write-road registry rejects ${label}`, () =>
    withFixture((root) => {
      const file = path.join(root, "tools/write-road-registry.json"),
        registry = JSON.parse(readFileSync(file, "utf8"));
      mutate(registry);
      writeFileSync(file, JSON.stringify(registry));
      assert.match(findWriteRoadRegistryViolations(root).join("\n"), expected);
    }));
}

test("write-road declarations cannot lose their inventory or their thin CLI consumer", () =>
  withFixture((root) => {
    const declaration = path.join(root, "packages/kernel/src/domain/action-declaration.ts"),
      original = readFileSync(declaration, "utf8");
    writeFileSync(declaration, original.replace("export const actionDeclarations", "const actionDeclarations"));
    assert.match(findWriteRoadRegistryViolations(root).join("\n"), /actionDeclarations must be exported as an array/u);
    writeFileSync(
      declaration,
      original.replace(
        'closure("task-complete", "task/complete", "lifecycle.event-publication")',
        'closure("task-complete", "task/complete")',
      ),
    );
    assert.match(findWriteRoadRegistryViolations(root).join("\n"), /actions must equal/u);
    writeFileSync(declaration, original.replaceAll("...(writeRoad === undefined ? {} : { writeRoad }),", ""));
    assert.match(
      findWriteRoadRegistryViolations(root).join("\n"),
      /missing lifecycle.event-publication action declarations/u,
    );
    writeFileSync(declaration, original);
    write(root, "packages/cli/src/cli/thin-command.ts", "export {};\n");
    assert.match(findWriteRoadRegistryViolations(root).join("\n"), /thin CLI is missing lifecycle action/u);
  }));

function withFixture(run) {
  const root = mkdtempSync(path.join(tmpdir(), "w3-write-roads-"));
  try {
    // The gate enumerates through git; the excludesFile pin keeps host-global ignores out.
    for (const args of [
      ["init", "--quiet"],
      ["config", "core.excludesFile", "/dev/null"],
    ])
      execFileSync("git", args, { cwd: root });
    write(
      root,
      "packages/kernel/src/domain/action-declaration.ts",
      readFileSync(new URL("../packages/kernel/src/domain/action-declaration.ts", import.meta.url), "utf8"),
    );
    write(root, "packages/kernel/src/domain/entity-kind-registry.ts", "export const entityKindContracts = [];\n");
    const domain = "packages/kernel/src/domain";
    for (const name of [
      "action-source-facets",
      "action-source-facets.ts",
      "action-source-facets.generated.ts",
      "ontology-facet-order.ts",
    ])
      cpSync(new URL(`../${domain}/${name}`, import.meta.url), path.join(root, domain, name), { recursive: true });
    write(
      root,
      "packages/cli/src/cli/thin-command.ts",
      `const actions = ["task-create", "task-submit", "task-review-execution", "task-respond-review", "task-rework", "task-complete", "task-transfer-owner", "repo-bootstrap"];\n`,
    );
    write(
      root,
      "packages/daemon/src/daemon-host/repo-cell.ts",
      `import { openSync } from "node:fs";\nopenSync(lockPath, "wx");\nconst store = makeTaskEventStore({ rootDir });\nconst service = makeTaskLifecycleService({ eventStore: store, projection });\nlet tail = Promise.resolve(); tail = tail.then(() => service.execute(command));\n`,
    );
    write(
      root,
      "packages/storage/src/store/task-event-store.ts",
      `const CANONICAL_EVENT_REF = "refs/ha/canonical"; prepareCommit(); finalizeRefs();\n`,
    );
    write(
      root,
      "packages/application/src/task-lifecycle-service.ts",
      `export function makeTaskLifecycleService(options) { options.eventStore.append(event); }\n`,
    );
    write(
      root,
      "tools/write-road-registry.json",
      JSON.stringify(
        {
          schema: "harness-anything/write-road-registry/v2",
          rows: [
            {
              id: "lifecycle.event-publication",
              actions: [
                "task-complete",
                "task-create",
                "task-rework",
                "task-review-execution",
                "task-respond-review",
                "task-submit",
                "task-transfer-owner",
              ],
              authority: "packages/daemon/src/daemon-host/repo-cell.ts",
              store: "packages/storage/src/store/task-event-store.ts",
              leasePolicy: "domain-contract",
              evidence: [
                "packages/daemon/src/daemon-host/repo-cell.ts",
                "packages/storage/src/store/task-event-store.ts",
              ],
            },
            {
              id: "workspace.bootstrap",
              actions: [
                "ledger-backup",
                "ledger-restore-drill",
                "daemon-repo-register",
                "repo-purge",
                "repo-unbind",
                "rbac-bootstrap",
                "repo-bootstrap",
              ],
              authority: "packages/daemon/src/daemon-host/daemon-host.ts",
              evidence: ["packages/daemon/src/daemon-host/daemon-host.ts"],
            },
            {
              id: "daemon.runtime-control",
              actions: ["daemon-start", "daemon-stop"],
              authority: "packages/daemon/src/daemon-host/runtime.ts",
              evidence: ["packages/daemon/src/daemon-host/runtime.ts"],
            },
            {
              id: "projection.sqlite",
              source: "task-event-store",
              authority: "packages/storage/src/projection/rebuildable-task-projection.ts",
              evidence: ["packages/storage/src/projection/rebuildable-task-projection.ts"],
            },
            {
              id: "fleet.edge-write",
              actions: [
                "fleet.doc.submit/v1",
                "fleet.task.command/v1",
                "fleet.schedule.command/v1",
                "fleet.runtime.event/v1",
                "fleet.runtime.archive/v1",
                "fleet.upload.begin/v1",
                "fleet.upload.chunk/v1",
                "fleet.upload.finish/v1",
              ],
              authority: "packages/daemon/src/daemon-host/fleet-edge-write.ts",
              evidence: ["packages/daemon/src/daemon-host/fleet-edge-write.ts"],
            },
            {
              id: "fleet.center-write",
              actions: [
                "fleet.doc.submit/v1",
                "fleet.task.command/v1",
                "fleet.schedule.command/v1",
                "fleet.runtime.event/v1",
                "fleet.runtime.archive/v1",
                "fleet.upload.begin/v1",
                "fleet.upload.chunk/v1",
                "fleet.upload.finish/v1",
              ],
              authority: "packages/daemon/src/daemon-host/fleet/center-listener.ts",
              evidence: ["packages/daemon/src/daemon-host/fleet/center-listener.ts"],
            },
          ],
          physicalWriteFiles: ["packages/daemon/src/daemon-host/repo-cell.ts"],
        },
        null,
        2,
      ),
    );
    for (const file of [
      "packages/daemon/src/daemon-host/daemon-host.ts",
      "packages/daemon/src/daemon-host/runtime.ts",
      "packages/storage/src/projection/rebuildable-task-projection.ts",
      "packages/daemon/src/daemon-host/fleet-edge-write.ts",
      "packages/daemon/src/daemon-host/fleet/center-listener.ts",
    ])
      write(root, file, "export {};\n");
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function write(root, relative, body) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}
