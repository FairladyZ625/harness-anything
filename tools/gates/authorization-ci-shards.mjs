import { hash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { mergeAuthorizationProofs } from "./authorization-audit-shards.mjs";
import { git } from "./git.mjs";

export const AUTHORIZATION_CI_SHARD_COUNT = 2;
const schema = "authorization-proof-shard/v1";
const fileName = (index) => `authorization-shard-${index}.json`;

function parseShardCount(raw, source) {
  if (raw === undefined) return AUTHORIZATION_CI_SHARD_COUNT;
  if (!/^\d+$/u.test(String(raw))) throw new Error(`${source} must be a positive integer`);
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1 || count > 64)
    throw new Error(`${source} must be a positive integer no greater than 64`);
  return count;
}

function parsePartition(value) {
  const match = /^(\d+)\/(\d+)$/u.exec(String(value ?? ""));
  if (!match) throw new Error("--partition requires <index>/<count>");
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || count < 1 || index < 0 || index >= count)
    throw new Error("--partition requires an index from 0 to count - 1");
  return { index, count };
}

export function authorizationCiRun(rootDir, changedFiles, env = process.env, cli = {}) {
  const { AUTHORIZATION_CI_MODE: mode, AUTHORIZATION_CI_DIR: dir, AUTHORIZATION_CI_DATE: today } = env;
  const cliMode = cli.partition ? "shard" : cli.collectShards ? "collect" : undefined;
  const effectiveMode = cliMode ?? mode;
  if (effectiveMode === undefined) return null;
  if (effectiveMode === "blocked") throw new Error("a required quick-gate job failed, was cancelled, or did not run");
  const effectiveDir = cli.collectShards ?? cli.dir ?? dir ?? (cli.partition ? rootDir : undefined);
  const effectiveToday = cli.today ?? today ?? new Date().toISOString().slice(0, 10);
  if (
    (effectiveMode !== "shard" && effectiveMode !== "collect") ||
    !effectiveDir ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(effectiveToday) ||
    Number.isNaN(Date.parse(effectiveToday)) ||
    effectiveToday !== new Date(effectiveToday).toISOString().slice(0, 10)
  )
    throw new Error("authorization CI requires a proof directory and the workflow's UTC audit date");
  const revision = git(rootDir, ["rev-parse", "HEAD"]).trim();
  if (env.GITHUB_SHA !== undefined && revision !== env.GITHUB_SHA)
    throw new Error("authorization CI checkout does not match GITHUB_SHA");
  const requestedPartition = cli.partition ? parsePartition(cli.partition) : null;
  const count =
    requestedPartition?.count ?? parseShardCount(env.AUTHORIZATION_CI_SHARD_COUNT, "AUTHORIZATION_CI_SHARD_COUNT");
  const stamp = {
    revision,
    today: effectiveToday,
    scope: hash("sha256", JSON.stringify(changedFiles ?? null)),
    count,
  };
  if (effectiveMode === "collect") return { mode: effectiveMode, dir: effectiveDir, stamp };
  const partition = requestedPartition ?? {
    index: Number(env.AUTHORIZATION_CI_SHARD),
    count,
  };
  if (
    !Number.isInteger(partition.index) ||
    String(partition.index) !== (requestedPartition ? String(partition.index) : env.AUTHORIZATION_CI_SHARD) ||
    partition.index < 0 ||
    partition.index >= count
  )
    throw new Error(`authorization CI requires a shard index within 0..${count - 1}`);
  return { mode: effectiveMode, dir: effectiveDir, stamp, partition };
}

export function serializeAuthorizationShard({ stamp, partition: { index } }, proof) {
  return JSON.stringify({ schema, stamp, index, ...proof });
}

export function readAuthorizationShards({ dir, stamp }, inventory) {
  const files = Array.from({ length: stamp.count }, (_, index) => fileName(index));
  const actualFiles = readdirSync(dir).sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify([...files].sort()))
    throw new Error(
      `authorization CI needs every shard exactly once (expected ${files.join(", ")}; found ${actualFiles.join(", ")})`,
    );
  const parts = files.map((file, index) => {
    const part = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    if (
      part?.schema !== schema ||
      part.index !== index ||
      JSON.stringify(part.stamp) !== JSON.stringify(stamp) ||
      !Array.isArray(part.rows) ||
      !Array.isArray(part.sourceProofs)
    )
      throw new Error(`authorization shard ${index} has invalid proof data or incompatible audit inputs`);
    return part;
  });
  const proof = mergeAuthorizationProofs(parts);
  const routes = proof.rows.map(({ index, id }) => [index, id]);
  const sources = proof.sourceProofs.map(({ ordinal, row }) => [ordinal, row.id, row.kind, row.route]);
  for (const [key, actual] of Object.entries({ routes, sources })) {
    if (JSON.stringify(actual) !== JSON.stringify(inventory[key]))
      throw new Error(
        `authorization shard coverage differs for ${key} (expected ${inventory[key].length}; found ${actual.length})`,
      );
  }
  return proof;
}
