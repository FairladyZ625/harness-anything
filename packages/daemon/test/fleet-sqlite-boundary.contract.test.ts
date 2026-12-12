// harness-test-tier: contract
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

// Only offline relocation and switchover have a synchronous open. The diagnostic export in
// replica-document-heal is also used by offline callers. Online callers must use inspectReplica.
const legacyOpens = new Set([
  "fleet/center-relocation-command.ts",
  "fleet/center-switchover-command.ts",
  "fleet/center-switchover-transport.ts",
  "fleet/replica-document-heal.ts",
]);

function checkBoundary(file: string, source: string) {
  if (file === "fleet/replication-reader-worker.ts") return;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  let opens = 0;
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) {
      if (node.text === "openSqliteEventStore") opens++;
      assert.notEqual(node.text, "node:sqlite", file);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      assert.notEqual(node.expression.text, "inspectMissingReplicaDocumentHeadBlobs", file);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  // The old import and call are counted separately. Namespace access and aliased imports count too.
  assert.ok(opens <= (legacyOpens.has(file) ? 2 : 0), file + " directly opens SQLite on the daemon thread");
}

test("online fleet handlers cannot add synchronous SQLite opens", () => {
  const root = path.resolve(import.meta.dirname, "../src/daemon-host");
  const fleet = readdirSync(path.join(root, "fleet"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => "fleet/" + name.split(path.sep).join("/"));
  assert.ok(fleet.includes("fleet/center-listener.ts"));
  for (const file of [...fleet, "fleet-center-admission.ts", "runtime-result-read.ts"]) {
    checkBoundary(file, readFileSync(path.join(root, file), "utf8"));
  }
});

test("the boundary rejects a new aliased scan and a direct SQLite import", () => {
  const file = "fleet/center-listener.ts";
  assert.throws(
    () =>
      checkBoundary(
        file,
        'import {openSqliteEventStore as open} from "@harness-anything/storage"; open(options).documentHeads()',
      ),
    /directly opens SQLite/u,
  );
  assert.throws(() => checkBoundary(file, 'await import("node:sqlite")'), assert.AssertionError);
});
