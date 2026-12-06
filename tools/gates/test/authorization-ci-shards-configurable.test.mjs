// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AUTHORIZATION_CI_SHARD_COUNT, authorizationCiRun } from "../authorization-ci-shards.mjs";
import { authorizationShardBuckets, partitionAuthorizationSources } from "../authorization-audit-shards.mjs";
import { loadAuthorizationInputs } from "../ontology-durable-action-authorization.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("configurable authorization partitions cover every route and source once at K=2, 4, and 8", () => {
  const sourcesFor = (route, role, ...candidateIds) =>
    candidateIds.map((candidateId) => ({ route, role, candidateId }));
  const actions = [
    { kind: "daemon-start", ontology: { sources: sourcesFor("daemon:bin", "effect", "start-1", "start-2") } },
    {
      kind: "migrate-storage",
      ontology: { sources: sourcesFor("daemon:bin", "effect", "migrate-1", "migrate-2") },
    },
    {
      kind: "script-run",
      ontology: {
        sources: [
          ...sourcesFor("script-run", "script", "script-1", "script-2"),
          ...sourcesFor("script-run", "client", "client"),
        ],
      },
    },
    { kind: "cli", ontology: { sources: sourcesFor("cli:ha", "effect", "native-cli") } },
  ];
  const durable = [{ id: "task.start" }, { id: "task.attest" }, { id: "script-run" }];
  const buckets = authorizationShardBuckets(actions, durable);
  const expectedSources = actions
    .flatMap((action) => action.ontology.sources.map((source) => source.candidateId))
    .sort();

  for (const count of [2, 4, 8]) {
    const shards = Array.from({ length: count }, (_, index) =>
      partitionAuthorizationSources(actions, buckets, { index, count }),
    );
    const sourceIds = shards.flatMap((shard) =>
      shard.flatMap((action) => action.ontology.sources.map((source) => source.candidateId)),
    );
    assert.deepEqual(sourceIds.sort(), expectedSources, `K=${count} covers all sources`);
    assert.equal(new Set(sourceIds).size, expectedSources.length, `K=${count} assigns each source once`);

    const routeOwners = durable.map(({ id }) =>
      shards.flatMap((_, index) => (buckets.get(id) % count === index ? [index] : [])),
    );
    assert.ok(
      routeOwners.every((owners) => owners.length === 1),
      `K=${count} assigns each route once`,
    );
  }
});

test("authorization CI keeps the four-shard default and accepts K=8 in CI and local CLI modes", (t) => {
  assert.equal(AUTHORIZATION_CI_SHARD_COUNT, 4);
  const dir = mkdtempSync(path.join(tmpdir(), "authorization-configurable-shards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const today = "2026-11-20";
  const githubShard = authorizationCiRun(repoRoot, ["packages/daemon/src/example.ts"], {
    AUTHORIZATION_CI_MODE: "shard",
    AUTHORIZATION_CI_DIR: dir,
    AUTHORIZATION_CI_DATE: today,
    AUTHORIZATION_CI_SHARD: "7",
    AUTHORIZATION_CI_SHARD_COUNT: "8",
  });
  assert.deepEqual(githubShard.partition, { index: 7, count: 8 });
  assert.equal(githubShard.stamp.count, 8);

  const localShard = authorizationCiRun(repoRoot, [], { AUTHORIZATION_CI_DATE: today }, { partition: "5/8" });
  assert.deepEqual(localShard.partition, { index: 5, count: 8 });
  assert.equal(localShard.stamp.count, 8);

  const localCollector = authorizationCiRun(repoRoot, [], { AUTHORIZATION_CI_DATE: today }, { collectShards: dir });
  assert.equal(localCollector.mode, "collect");
  assert.equal(localCollector.stamp.count, AUTHORIZATION_CI_SHARD_COUNT);

  assert.throws(
    () =>
      authorizationCiRun(repoRoot, [], {
        AUTHORIZATION_CI_MODE: "collect",
        AUTHORIZATION_CI_DIR: dir,
        AUTHORIZATION_CI_DATE: today,
        AUTHORIZATION_CI_SHARD_COUNT: "0",
      }),
    /AUTHORIZATION_CI_SHARD_COUNT must be a positive integer/u,
  );
  assert.throws(
    () => authorizationCiRun(repoRoot, [], { AUTHORIZATION_CI_DATE: today }, { partition: "8/8" }),
    /index from 0 to count - 1/u,
  );
});

test("the four-shard CI default partitions the live repository durable descriptors and sources without gap or overlap", async () => {
  const inputs = await loadAuthorizationInputs(repoRoot);
  const durable = inputs.descriptors.filter((descriptor) => descriptor.commandClass !== "repo-read");
  const actions = (inputs.constants.actionDeclarations ?? []).filter((action) => action.ontology?.sources?.length);
  const buckets = authorizationShardBuckets(actions, durable);

  const expectedRoutes = durable.map((descriptor, index) => `${index}:${descriptor.id}`).sort();
  const expectedSources = actions
    .flatMap((action) => action.ontology.sources.map((source) => source.candidateId))
    .sort();

  const shardRoutes = Array.from({ length: AUTHORIZATION_CI_SHARD_COUNT }, (_, shardIndex) =>
    durable
      .map((descriptor, index) => ({ descriptor, index }))
      .filter(({ descriptor }) => buckets.get(descriptor.id) % AUTHORIZATION_CI_SHARD_COUNT === shardIndex)
      .map(({ descriptor, index }) => `${index}:${descriptor.id}`),
  );
  const shardSources = Array.from({ length: AUTHORIZATION_CI_SHARD_COUNT }, (_, shardIndex) =>
    partitionAuthorizationSources(actions, buckets, {
      index: shardIndex,
      count: AUTHORIZATION_CI_SHARD_COUNT,
    }).flatMap((action) => action.ontology.sources.map((source) => source.candidateId)),
  );

  assert.ok(shardRoutes.every((routes) => routes.length > 0));
  assert.ok(shardSources.every((sources) => sources.length > 0));
  assert.deepEqual(shardRoutes.flat().sort(), expectedRoutes);
  assert.deepEqual(shardSources.flat().sort(), expectedSources);
});
