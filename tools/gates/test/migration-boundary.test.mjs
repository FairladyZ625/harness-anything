// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { checkMigrationBoundary, findMigrationBoundaryLeaks } from "../migration-boundary.mjs";

test("historical format adapters stay within the storage migration boundary", () => {
  assert.deepEqual(checkMigrationBoundary(process.cwd()), []);
});

test("the gate rejects a compatibility implementation added to the application hot path", () => {
  assert.deepEqual(
    findMigrationBoundaryLeaks(
      "export function readLegacyMigrationSource() { return []; }",
      "packages/application/src/legacy-reader.ts",
    ),
    [
      {
        file: "packages/application/src/legacy-reader.ts",
        line: 1,
        reason: "compatibility implementation readLegacyMigrationSource belongs in the migration boundary",
      },
    ],
  );
});

test("the gate rejects importing a migration adapter into an unregistered production module", () => {
  const violations = findMigrationBoundaryLeaks(
    'import { readLegacyMigrationSource } from "../../storage/src/migration/legacy-document-source.ts";',
    "packages/kernel/src/domain/legacy-reader.ts",
  );
  assert.equal(violations.length, 1);
  assert.match(violations[0].reason, /compatibility import readLegacyMigrationSource/u);
});

test("the gate rejects namespace imports that bypass the named migration allowlist", () => {
  const violations = findMigrationBoundaryLeaks(
    'import * as migration from "../../storage/src/migration/legacy-document-source.ts";',
    "packages/application/src/legacy-reader.ts",
  );
  assert.equal(violations.length, 1);
  assert.match(violations[0].reason, /implementation import/u);
});

test("the migration directory is a positive control for historical decoders", () => {
  assert.deepEqual(
    findMigrationBoundaryLeaks(
      "export function decodeLegacyEventBytes() { return {}; }",
      "packages/storage/src/migration/legacy-reader.ts",
    ),
    [],
  );
});

test("only registered storage entrypoints can publish migration APIs", () => {
  assert.deepEqual(
    findMigrationBoundaryLeaks(
      'export { readLegacyMigrationSource } from "./migration/legacy-document-source.ts";',
      "packages/storage/src/index.ts",
    ),
    [],
  );
  assert.equal(
    findMigrationBoundaryLeaks(
      'export { readLegacyMigrationSource } from "./migration/legacy-document-source.ts";',
      "packages/storage/src/unregistered-index.ts",
    ).length,
    1,
  );
});

test("active writer-epoch migration behavior stays on its exact compatibility exception", () => {
  assert.deepEqual(
    findMigrationBoundaryLeaks(
      "export function migrateLegacyWriterEpochDatabase() { return {}; }",
      "packages/storage/src/writer-epoch.ts",
    ),
    [],
  );
});
