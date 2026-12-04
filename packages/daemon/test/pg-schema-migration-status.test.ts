// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { PG_SCHEMA_MIGRATION_REMEDIATION, PostgresSchemaMigrationError } from "@harness-anything/storage";
import { unavailableStatus } from "../src/daemon-host/daemon-host-status.ts";
import { runOfflineStorageCommand } from "../src/daemon-host/offline-storage.ts";
import { causeClassOf } from "../src/daemon-host/repo-cell-cause.ts";

test("PostgreSQL schema migration and runtime safety errors classify as infrastructure and surface nextAction", () => {
  const migrationError = new PostgresSchemaMigrationError(
    "pg_schema_migration_required",
    'PostgreSQL schema migration required before runtime role "ha_runtime" can attach (missing columns: ha_content_blobs.storage_backend).',
    PG_SCHEMA_MIGRATION_REMEDIATION,
    { missingColumns: ["ha_content_blobs.storage_backend"] },
  );
  assert.equal(causeClassOf(migrationError), "infrastructure");
  const status = unavailableStatus("center-repo", "/srv/ha-center/repos/main", "center", migrationError);
  assert.equal(status.state, "unavailable");
  assert.equal(status.causeClass, "infrastructure");
  assert.equal(status.nextAction, PG_SCHEMA_MIGRATION_REMEDIATION);
  assert.match(status.lastError ?? "", /ha_content_blobs\.storage_backend/u);

  // Worker-deserialized error where nextAction lives inside `data.nextAction`.
  const serializedWorkerError = Object.assign(new Error("unmigrated PG schema"), {
    code: "pg_schema_migration_required",
    data: { nextAction: PG_SCHEMA_MIGRATION_REMEDIATION },
  });
  const workerStatus = unavailableStatus("center-repo", "/srv/ha-center/repos/main", "center", serializedWorkerError);
  assert.equal(workerStatus.causeClass, "infrastructure");
  assert.equal(workerStatus.nextAction, PG_SCHEMA_MIGRATION_REMEDIATION);

  for (const code of ["pg_runtime_role_unsafe", "pg_synchronous_commit_unsafe"]) {
    assert.equal(causeClassOf(Object.assign(new Error(code), { code })), "infrastructure");
  }
});

test("offline migrate pg validates CLI flags and emits structured JSON receipts", async () => {
  const captured: Record<string, unknown>[] = [];
  const origLog = console.log;
  console.log = (line: unknown) => {
    if (typeof line === "string") captured.push(JSON.parse(line) as Record<string, unknown>);
  };
  const savedOwnerUrl = process.env.HARNESS_PG_SCHEMA_OWNER_URL;
  const savedMigrationUrl = process.env.HARNESS_PG_MIGRATION_URL;
  delete process.env.HARNESS_PG_SCHEMA_OWNER_URL;
  delete process.env.HARNESS_PG_MIGRATION_URL;
  try {
    assert.equal(await runOfflineStorageCommand(["migrate", "pg", "--help"]), 0);
    assert.equal(captured.at(-1)?.ok, true);
    assert.match(String(captured.at(-1)?.usage ?? ""), /ha migrate pg/u);

    assert.equal(await runOfflineStorageCommand(["migrate", "pg", "--check"]), 1);
    assert.equal(captured.at(-1)?.ok, false);
    assert.equal(captured.at(-1)?.code, "missing_field");

    assert.equal(await runOfflineStorageCommand(["migrate", "pg", "--check", "--dry-run", "--url", "postgres://x"]), 1);
    assert.equal(captured.at(-1)?.code, "invalid_field");

    assert.equal(await runOfflineStorageCommand(["migrate", "pg", "--url", "postgres://a", "--url-env", "PG_URL"]), 1);
    assert.equal(captured.at(-1)?.code, "invalid_field");

    assert.equal(await runOfflineStorageCommand(["migrate", "pg", "--bogus"]), 1);
    assert.equal(captured.at(-1)?.code, "unknown_field");
  } finally {
    console.log = origLog;
    if (savedOwnerUrl !== undefined) process.env.HARNESS_PG_SCHEMA_OWNER_URL = savedOwnerUrl;
    if (savedMigrationUrl !== undefined) process.env.HARNESS_PG_MIGRATION_URL = savedMigrationUrl;
  }
});
