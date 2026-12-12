// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { serializeAuthorizationShard } from "../authorization-ci-shards.mjs";
import { replaceSourceOnce } from "./helpers.mjs";
import { incrementalSourceCopy as sourceCopy } from "./authorization-baseline.mjs";
import {
  auditAuthorizationPart,
  auditDurableActionAuthorization,
  collectAuthorizationAudit,
  loadAuthorizationInputs,
} from "../ontology-durable-action-authorization.mjs";
import { exitCodeFor } from "../ontology-gate-lib.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("CI shards preserve the serial verdict when a multiplexed GUI client is mutated to call an unauthorized route", async (t) => {
  const dir = sourceCopy(t, {
    copyPackages: ["gui", "daemon", "authorization", "application", "kernel"],
  });
  const file = "packages/gui/src/renderer/task-actions.ts";
  const only = [
    "task.start",
    "task.attest",
    "task.complete",
    "task.consent",
    "task.pin",
    "task.progress.append",
    "task.rework",
    "task.submit",
    "task.unpin",
  ];
  const inputs = await loadAuthorizationInputs(repoRoot);
  const today = new Date().toISOString().slice(0, 10);
  const options = { sourceRoot: dir, only, today };
  const changedFiles = [file];
  const serial = () => auditDurableActionAuthorization(repoRoot, inputs, { ...options, changedFiles });
  const parallel = async () => {
    const proofs = mkdtempSync(path.join(tmpdir(), "authorization-shards-"));
    t.after(() => rmSync(proofs, { recursive: true, force: true }));
    // The 4-shard CI collector contract is verified in the incremental suite; two partitions here cross shard
    // boundaries for the multiplexed client without doubling full-repo AST builds in CI.
    const stamp = { today, count: 2 };
    const rowsPerPartition = [];
    for (let index = 0; index < stamp.count; index++) {
      const partition = { index, count: stamp.count };
      const part = await auditAuthorizationPart(repoRoot, inputs, changedFiles, {
        ...options,
        partition,
        concurrency: 1,
      });
      rowsPerPartition.push(part.rows.length);
      writeFileSync(
        path.join(proofs, `authorization-shard-${index}.json`),
        serializeAuthorizationShard({ stamp, partition }, part),
      );
    }
    const result = collectAuthorizationAudit(repoRoot, inputs, { dir: proofs, stamp }, { ...options, changedFiles });
    return { result, rowsPerPartition };
  };
  const { result: green, rowsPerPartition } = await parallel();
  assert.ok(
    rowsPerPartition.every((count) => count > 0),
    "the valid client scope crosses every partition",
  );
  assert.deepEqual(green, serial());
  assert.deepEqual(green.findings, []);
  assert.equal(green.rows.find((row) => row.id === "task.start")?.ok, true);
  assert.equal(green.rows.find((row) => row.id === "task.attest")?.ok, true);
  const target = path.join(dir, file),
    original = readFileSync(target, "utf8");
  const mutated = replaceSourceOnce(
    replaceSourceOnce(
      original,
      'import { harnessClient } from "./api-client.ts";',
      'import { harnessClient } from "./api-client.ts";\nimport { invoke } from "./api-client-invoke.ts";',
      file,
    ),
    "await harnessClient.taskAttest({",
    'await invoke("unauthorized.route" as never, {',
    file,
  );
  writeFileSync(target, mutated);
  const { result: red } = await parallel();
  assert.deepEqual(red, serial());
  assert.ok(red.findings.length > 0);
  assert.equal(exitCodeFor("ratchet", red.findings.length), 1);
  const clientSource = red.sourceRows.find((row) =>
    row.id.includes("task-actions.ts#useTaskActions.once.promise:973c6c96"),
  );
  assert.equal(clientSource?.ok, false);
  assert.ok(red.findings.some((finding) => finding.startsWith(`${clientSource.id}: `)));
  console.log(
    `AUTHORIZATION_NEGATIVE_CONTROL ${JSON.stringify({ candidateId: clientSource.id, findings: red.findings })}`,
  );
});
