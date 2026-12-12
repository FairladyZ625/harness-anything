// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { shardedAudit } from "../ontology-durable-action-authorization.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

// dec_B9B5BF3C86195DF4186D01668D/CH3 & dec_88CAA23DE4907261D7ECB107ED/CH1: every shard must share
// technical-port/support roots when computing changedAuthorizationScope so tooling helper edits
// never cause one shard to run scoped (0 descriptors) while sibling shards fall back to full.
test("shardedAudit keeps consistent incremental scope across shards when changed files reach only technical-port tooling sources", async () => {
  const result = await shardedAudit(
    repoRoot,
    [
      "tools/affected-tests.mjs",
      "tools/affected-tests.test.mjs",
      "tools/test-tier-manifest.mjs",
      "tools/check-cli-path-contract.mjs",
    ],
    { shardCount: 4, concurrency: 2 },
  );
  assert.deepEqual(result.findings, []);
  assert.ok(
    result.rows.length > 0 && result.rows.length < 100,
    `expected scoped descriptor rows (1..99), got ${result.rows.length}`,
  );
  assert.ok(result.rows.every((row) => row.ok));
  assert.ok(result.sourceRows.length >= 1, "technical-port tooling importers are verified in incremental scope");
  assert.ok(result.sourceRows.every((row) => row.ok));
  assert.ok(
    result.sourceRows.some(
      (row) =>
        row.authority === "technical-port" &&
        row.evidence.some((line) => line.includes("node_modules/@types/node/fs.d.ts#fs.writeFileSync")),
    ),
    "workers resolve the technical-port binding declared for the tooling helper",
  );
});
