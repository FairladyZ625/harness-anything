#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { resolvePostgresEventStoreScope } from "../packages/storage/src/pg/backend.ts";
import { createContentBlobStore } from "../packages/storage/src/postgres/s3-content-blob-store.ts";
import { migratePgContentBlobsToS3 } from "../packages/storage/src/postgres/migrate-pg-content-blobs.ts";

function parseArgs(argv) {
  const options = { batchSize: 1, parallelism: 4, minBytes: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run" || argument === "--verify-only")
      options[argument.slice(2).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())] = true;
    else if (["--config", "--repo", "--batch-size", "--concurrency", "--min-bytes", "--cursor"].includes(argument)) {
      const value = argv[++index];
      if (!value) throw new TypeError(`${argument} requires a value`);
      const key = argument.slice(2).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
      options[key === "concurrency" ? "parallelism" : key] = ["batchSize", "concurrency", "minBytes"].includes(key)
        ? Number(value)
        : value;
    } else throw new TypeError(`Unknown argument ${argument}`);
  }
  if (!options.config || !options.repo)
    throw new TypeError(
      "Usage: node --experimental-strip-types tools/migrate-pg-blobs-to-s3.mjs --config <daemon-storage.json> --repo <repo-id> [options]",
    );
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2)),
    document = JSON.parse(await readFile(options.config, "utf8")),
    storage = document[options.repo];
  if (!storage || storage.backend !== "postgres" || !storage.blobStore) {
    throw new TypeError(`Repository ${options.repo} must configure PostgreSQL and blobStore in daemon-storage.json`);
  }
  const pool = new Pool({ connectionString: storage.connectionString, max: options.parallelism }),
    blobStore = createContentBlobStore(storage.blobStore);
  try {
    const result = await migratePgContentBlobsToS3({
      pool,
      scope: resolvePostgresEventStoreScope(storage.scope),
      blobStore,
      batchSize: options.batchSize,
      parallelism: options.parallelism,
      minBytes: options.minBytes,
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.dryRun ? { dryRun: true } : {}),
      ...(options.verifyOnly ? { verifyOnly: true } : {}),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.failed.length > 0) process.exitCode = 1;
  } finally {
    await Promise.all([pool.end(), blobStore.close?.()]);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
