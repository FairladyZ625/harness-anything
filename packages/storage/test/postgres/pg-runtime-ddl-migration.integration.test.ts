// harness-test-tier: integration
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  PG_SCHEMA_MIGRATION_REMEDIATION,
  PostgresSchemaMigrationError,
  createPgTaskQueryReader,
  migratePostgresSchema,
} from "../../src/pg/index.ts";
import {
  POSTGRES_SCOPE_SCHEMA_CONTRACT,
  makePgCanonicalEventStore,
  makePostgresTaskEventStore,
} from "../../src/postgres/index.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";

test("PostgreSQL 18.3 least-privilege runtime preflight and online idempotent DDL migration", async () => {
  const fixture = await startManagedPostgresFixture(),
    runtimePassword = `rt_${randomUUID().replaceAll("-", "")}`,
    adminPassword = `adm_${randomUUID().replaceAll("-", "")}`,
    { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT,
    workDir = mkdtempSync(path.join(tmpdir(), "ha-pg-ddl-mig-"));
  initRepo(workDir);
  const sqlite = makeTaskEventStore({ repoId: "pg-ddl-mig-fixture", rootDir: workDir });

  let runtimePool: Pool | undefined;
  try {
    await fixture.adminPool.query(`ALTER ROLE postgres WITH PASSWORD '${adminPassword}'`);
    await fixture.adminPool.query(`CREATE ROLE "${roles.schemaOwner}" ${roleAttributes.schemaOwner}`);
    await fixture.adminPool.query(
      `CREATE ROLE "${roles.runtime}" ${roleAttributes.runtime} PASSWORD '${runtimePassword}'`,
    );
    await fixture.adminPool.query(`CREATE ROLE "${roles.migration}" ${roleAttributes.migration}`);
    await fixture.adminPool.query(`GRANT pg_read_all_stats TO "${roles.schemaOwner}" WITH INHERIT TRUE`);
    await fixture.adminPool.query(`GRANT CREATE ON SCHEMA public TO "${roles.schemaOwner}"`);

    const managementUrl = `postgres://postgres:${adminPassword}@127.0.0.1:${fixture.port}/postgres`,
      runtimeUrl = `postgres://${roles.runtime}:${runtimePassword}@127.0.0.1:${fixture.port}/postgres`;

    // Fresh empty DB: --check reports missing tables; ha_runtime is refused for DDL; apply initializes schema.
    const emptyCheck = await migratePostgresSchema({ connectionString: managementUrl, mode: "check" });
    assert.equal(emptyCheck.ok, false);
    assert.equal(emptyCheck.code, "pg_schema_migration_required");
    assert.equal(emptyCheck.target.includes(adminPassword), false);
    assert.ok(emptyCheck.inspection.missingTables.includes("ha_content_blobs"));
    assert.ok(emptyCheck.inspection.missingTables.includes("ha_events"));

    await assert.rejects(
      () => migratePostgresSchema({ connectionString: runtimeUrl, mode: "apply" }),
      (err: unknown) =>
        err instanceof PostgresSchemaMigrationError &&
        err.code === "pg_migration_role_forbidden" &&
        err.message.includes(roles.runtime),
    );

    const bootstrapApply = await migratePostgresSchema({ connectionString: managementUrl, mode: "apply" });
    assert.equal(bootstrapApply.ok, true);
    assert.equal(bootstrapApply.effectiveSchemaOwner, roles.schemaOwner);
    assert.equal(bootstrapApply.migrationRequired, false);

    // Simulate blue-green upgrade onto a legacy pre-PR-#4929 database missing ha_content_blobs.storage_backend.
    const legacyBody = Buffer.from("legacy-inline-blob-preserved-across-online-ddl");
    const legacySha = sha256Bytes(legacyBody);
    await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
    try {
      await fixture.adminPool.query("DROP TABLE ha_content_blobs");
      await fixture.adminPool.query(`CREATE TABLE ha_content_blobs (
        tenant_id text NOT NULL,
        project_id text NOT NULL,
        sha256 text NOT NULL,
        size bigint NOT NULL CHECK (size >= 0),
        body bytea NOT NULL,
        readers text[] NOT NULL DEFAULT '{}',
        policy_epoch bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (tenant_id, project_id, sha256),
        CHECK (octet_length(body) = size)
      )`);
      await fixture.adminPool.query(
        "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7)",
        ["tenant-mig", "project-mig", legacySha, legacyBody.byteLength, legacyBody, ["reader-a"], 1],
      );
      await fixture.adminPool.query(`REVOKE SELECT ON ha_projection_meta FROM "${roles.runtime}"`);
    } finally {
      await fixture.adminPool.query("RESET ROLE");
    }

    // Case 1: --check and --dry-run detect exact missing columns, legacy NOT NULL, constraints, RLS, and grants.
    const legacyCheck = await migratePostgresSchema({ connectionString: managementUrl, mode: "check" });
    assert.equal(legacyCheck.ok, false);
    assert.equal(legacyCheck.code, "pg_schema_migration_required");
    assert.deepEqual(legacyCheck.inspection.missingColumns, ["ha_content_blobs.storage_backend"]);
    assert.deepEqual(legacyCheck.inspection.legacyNotNullColumns, ["ha_content_blobs.body"]);
    assert.deepEqual(legacyCheck.inspection.missingConstraints, [
      "ha_content_blobs.ha_content_blobs_body_backend_check",
      "ha_content_blobs.ha_content_blobs_storage_backend_check",
    ]);
    assert.ok(legacyCheck.inspection.missingRlsTables.includes("ha_content_blobs"));
    assert.ok(legacyCheck.inspection.missingRuntimePrivileges.includes(`${roles.runtime}:ha_projection_meta:SELECT`));

    const dryRun = await migratePostgresSchema({ connectionString: managementUrl, mode: "dry-run" });
    assert.equal(dryRun.ok, true);
    assert.equal(dryRun.migrationRequired, true);
    assert.equal(dryRun.plan?.indexBuild, "concurrent");
    // Verify dry-run performed zero DDL mutations.
    const postDryRunCols = await fixture.adminPool.query(
      "SELECT attname FROM pg_attribute WHERE attrelid = 'ha_content_blobs'::regclass AND attname = 'storage_backend'",
    );
    assert.equal(postDryRunCols.rowCount, 0);

    // Case 4: ha_runtime is refused for migration AND fails fast on startup with structured diagnostic.
    await assert.rejects(
      () => migratePostgresSchema({ connectionString: runtimeUrl, mode: "apply" }),
      (err: unknown) => err instanceof PostgresSchemaMigrationError && err.code === "pg_migration_role_forbidden",
    );

    const scope = { tenantId: "tenant-mig", projectId: "project-mig", policyEpoch: 1, readers: ["reader-a"] };
    assert.throws(
      () =>
        createPgTaskQueryReader({
          connectionString: runtimeUrl,
          repoId: "mig-repo",
          path: workDir,
          scope,
          requireRuntimeRole: true,
        }),
      (err: unknown) => {
        const record = err as Record<string, unknown>;
        return (
          err instanceof Error &&
          record.code === "pg_schema_migration_required" &&
          record.nextAction === PG_SCHEMA_MIGRATION_REMEDIATION &&
          err.message.includes("ha_content_blobs.storage_backend") &&
          err.message.includes("ha migrate pg")
        );
      },
    );

    assert.throws(
      () =>
        makePgCanonicalEventStore({
          storage: { backend: "postgres", connectionString: runtimeUrl, scope },
          repoId: "mig-repo",
          rootDir: workDir,
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "pg_schema_migration_required" &&
        err.message.includes("ha_content_blobs.storage_backend"),
    );

    // Case 2: ha_schema_owner executes online migration TWICE (100% idempotent) and preserves legacy rows.
    const firstApply = await migratePostgresSchema({ connectionString: managementUrl, mode: "apply" });
    assert.equal(firstApply.ok, true);
    assert.equal(firstApply.effectiveSchemaOwner, roles.schemaOwner);
    assert.equal(firstApply.before?.migrationRequired, true);
    assert.equal(firstApply.after?.migrationRequired, false);

    const secondApply = await migratePostgresSchema({ connectionString: managementUrl, mode: "apply" });
    assert.equal(secondApply.ok, true);
    assert.equal(secondApply.effectiveSchemaOwner, roles.schemaOwner);
    assert.equal(secondApply.before?.migrationRequired, false);
    assert.equal(secondApply.after?.migrationRequired, false);

    const postCheck = await migratePostgresSchema({ connectionString: managementUrl, mode: "check" });
    assert.equal(postCheck.ok, true);
    assert.equal(postCheck.migrationRequired, false);

    const preserved = (
      await fixture.adminPool.query<{ readonly storage_backend: string; readonly body: Buffer }>(
        "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
        [scope.tenantId, scope.projectId, legacySha],
      )
    ).rows[0]!;
    assert.equal(preserved.storage_backend, "pg");
    assert.deepEqual(preserved.body, legacyBody);

    // Least-privilege invariants: ha_event_entity_refs has no UPDATE; ha_runtime has no BYPASSRLS or DDL privileges.
    const refAcl = (
      await fixture.adminPool.query<{
        readonly allowed: boolean;
        readonly updates: boolean;
        readonly rolbypassrls: boolean;
      }>(
        `SELECT rolbypassrls,
                (has_table_privilege(rolname,'ha_event_entity_refs','SELECT')
                  AND has_table_privilege(rolname,'ha_event_entity_refs','INSERT')
                  AND has_table_privilege(rolname,'ha_event_entity_refs','DELETE')) AS allowed,
                has_table_privilege(rolname,'ha_event_entity_refs','UPDATE') AS updates
         FROM pg_roles WHERE rolname = $1`,
        [roles.runtime],
      )
    ).rows[0]!;
    assert.equal(refAcl.allowed, true);
    assert.equal(refAcl.updates, false);
    assert.equal(refAcl.rolbypassrls, false);

    runtimePool = new Pool({ connectionString: runtimeUrl, max: 2 });
    await assert.rejects(() => runtimePool!.query("CREATE TABLE forbidden_runtime_ddl (id int)"), { code: "42501" });

    // Case 3: ha_runtime attaches and writes/reads canonical events + content blobs with zero errors.
    const runtimeReader = createPgTaskQueryReader({
      connectionString: runtimeUrl,
      repoId: "mig-repo",
      path: workDir,
      scope,
      requireRuntimeRole: true,
    });
    try {
      const cut = runtimeReader.withSession((queries) => queries.readCut());
      assert.equal(cut.watermark, 0);
    } finally {
      runtimeReader.close();
    }

    const store = makePostgresTaskEventStore({ pool: runtimePool, repoId: "mig-repo", scope });
    const newBody = Buffer.from("post-migration-runtime-blob-payload");
    const newSha = sha256Bytes(newBody);
    const appendBundle = docBundle(sqlite, newBody.toString("utf8"), 1, "op-post-mig-1", "harness/post-mig.md");
    await store.append(appendBundle, 0, { repoId: "mig-repo", holderId: "writer-post-mig", epoch: 1 });

    const rangeBytes = (await store.execute({
      operation: "content-range",
      sha256: newSha,
      offset: 0,
      maxBytes: newBody.byteLength,
    })) as Uint8Array;
    assert.deepEqual(Buffer.from(rangeBytes), newBody);
    const head = (await store.execute({ operation: "head" })) as { readonly revision: number } | null;
    assert.equal(head?.revision, 1);
  } finally {
    await sqlite.drain();
    await runtimePool?.end();
    await fixture.close();
    removeTempRepository(workDir);
  }
});
