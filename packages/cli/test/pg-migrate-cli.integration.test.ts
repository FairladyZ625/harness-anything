// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalRoot, workspaceId } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "@harness-anything/storage";
import { withPolicyGroup } from "../../daemon/test/keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell } from "../../daemon/test/repo-settings.fixture.ts";
import { startManagedPostgresFixture } from "../../storage/test/postgres/managed-postgres.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const sourceCliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cliPackageRoot = path.resolve(path.dirname(sourceCliEntry), "..");
const repoRoot = path.resolve(cliPackageRoot, "../..");

function buildIsolatedCliDist(sandboxRoot: string): string {
  const tscEntry = path.join(repoRoot, "node_modules/typescript/bin/tsc");
  const daemonRoot = path.join(repoRoot, "packages/daemon");
  const daemonDist = path.join(daemonRoot, "dist/index.js");
  if (!existsSync(daemonDist)) {
    execFileSync(process.execPath, [tscEntry, "-p", path.join(daemonRoot, "tsconfig.build.json")], {
      cwd: daemonRoot,
      stdio: "inherit",
    });
    execFileSync(process.execPath, [path.join(daemonRoot, "scripts/copy-assets.mjs")], {
      cwd: daemonRoot,
      stdio: "inherit",
    });
  }
  const distDir = path.join(sandboxRoot, "dist");
  writeFileSync(path.join(sandboxRoot, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(sandboxRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  execFileSync(
    process.execPath,
    [tscEntry, "-p", path.join(cliPackageRoot, "tsconfig.build.json"), "--noEmit", "false", "--outDir", distDir],
    { cwd: cliPackageRoot, stdio: "inherit" },
  );
  cpSync(path.join(repoRoot, "packages/preset/assets"), path.join(distDir, "preset/assets"), { recursive: true });
  writeFileSync(path.join(distDir, "build-id.txt"), "test-dist-build\n", "utf8");
  return path.join(distDir, "cli/src/index.js");
}

function runCli(
  cliEntry: string,
  argv: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string } = {},
) {
  return spawnSync(process.execPath, [cliEntry, ...argv], {
    encoding: "utf8",
    input: options.stdin,
    env: { ...process.env, ...options.env },
    windowsHide: true,
  });
}

test("ha migrate pg runs from both source and dist without packages/storage/dist and recovers latched PG RepoCell", async () => {
  const fixture = await startManagedPostgresFixture(),
    sandboxRoot = mkdtempSync(path.join(tmpdir(), "ha-cli-pg-mig-")),
    repoDir = path.join(sandboxRoot, "center-repo"),
    cliSandbox = path.join(sandboxRoot, "cli-release"),
    runtimePassword = `rt_${randomUUID().replaceAll("-", "")}`,
    adminPassword = `adm_${randomUUID().replaceAll("-", "")}`,
    { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT;

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(cliSandbox, { recursive: true });

  let cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>> | undefined;
  try {
    const distCliEntry = buildIsolatedCliDist(cliSandbox);
    assert.equal(
      existsSync(path.join(repoRoot, "packages/storage/dist")),
      false,
      "standard release deployment builds daemon+cli+gui without packages/storage/dist",
    );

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

    // Initialize full schema once via source CLI, then downgrade ha_content_blobs to pre-PR-#4929 shape.
    const initialMigrate = runCli(sourceCliEntry, ["migrate", "pg", "--url", managementUrl, "--json"]);
    assert.equal(initialMigrate.status, 0, `${initialMigrate.stdout}\n${initialMigrate.stderr}`);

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
    } finally {
      await fixture.adminPool.query("RESET ROLE");
    }

    // 1. --check on unmigrated database exits 1 with missing ha_content_blobs.storage_backend and redacted password.
    const checkJson = runCli(distCliEntry, ["migrate", "pg", "--check", "--url", managementUrl, "--json"]);
    assert.equal(checkJson.status, 1, `${checkJson.stdout}\n${checkJson.stderr}`);
    const checkReceipt = JSON.parse(checkJson.stdout.trim()) as Record<string, unknown>;
    assert.equal(checkReceipt.ok, false);
    assert.equal(checkReceipt.code, "pg_schema_migration_required");
    assert.equal(String(checkReceipt.target).includes(adminPassword), false);
    const inspection = checkReceipt.inspection as { readonly missingColumns: readonly string[] };
    assert.deepEqual(inspection.missingColumns, ["ha_content_blobs.storage_backend"]);

    // Human-formatted --check writes actionable guidance to stderr.
    const checkHuman = runCli(distCliEntry, ["migrate", "pg", "--check", "--url", managementUrl]);
    assert.equal(checkHuman.status, 1);
    assert.match(checkHuman.stderr, /ha_content_blobs\.storage_backend/u);
    assert.match(checkHuman.stderr, /ha migrate pg/u);

    // --url-stdin pipes credentials without exposing them in argv or env.
    const dryRunStdin = runCli(distCliEntry, ["migrate", "pg", "--dry-run", "--url-stdin", "--json"], {
      stdin: `${managementUrl}\n`,
    });
    assert.equal(dryRunStdin.status, 0, `${dryRunStdin.stdout}\n${dryRunStdin.stderr}`);
    const dryRunReceipt = JSON.parse(dryRunStdin.stdout.trim()) as Record<string, unknown>;
    assert.equal(dryRunReceipt.ok, true);
    assert.equal(dryRunReceipt.migrationRequired, true);
    assert.equal(String(dryRunReceipt.target).includes(adminPassword), false);

    // 4. ha_runtime attempting DDL migration is explicitly refused.
    const runtimeForbidden = runCli(distCliEntry, ["migrate", "pg", "--url", runtimeUrl, "--json"]);
    assert.equal(runtimeForbidden.status, 1);
    const forbiddenReceipt = JSON.parse(runtimeForbidden.stdout.trim()) as Record<string, unknown>;
    assert.equal(forbiddenReceipt.code, "pg_migration_role_forbidden");

    // Daemon RepoCell opening as ha_runtime against unmigrated DB fails fast with infrastructure causeClass + nextAction.
    const storageConfig = {
      backend: "postgres" as const,
      connectionString: runtimeUrl,
      authorityConnectionString: managementUrl,
      scope: { tenantId: "tenant-cli", projectId: "project-cli", readers: ["person-1"], policyEpoch: 1 },
    };
    const cellInput = {
      rootDir: canonicalRoot(repoDir),
      repoId: workspaceId("center-pg-cell"),
      ownerId: "center-owner",
      storage: storageConfig,
    };

    let attachFailure: unknown;
    await assert.rejects(
      async () => {
        cell = await openBootstrappedRepoCell(cellInput);
      },
      (err: unknown) => {
        attachFailure = err;
        return true;
      },
    );
    const failureRecord = attachFailure as {
      readonly code?: string;
      readonly message?: string;
      readonly data?: { readonly nextAction?: string };
    };
    assert.equal(failureRecord.code, "pg_schema_migration_required");
    assert.match(failureRecord.message ?? "", /ha_content_blobs\.storage_backend/u);
    assert.match(failureRecord.data?.nextAction ?? "", /ha migrate pg/u);

    // 2. Run online migration TWICE from dist CLI via --url-env (100% idempotent, without packages/storage/dist).
    for (const attempt of [1, 2]) {
      const migrated = runCli(distCliEntry, ["migrate", "pg", "--url-env", "TEST_PG_SCHEMA_OWNER_URL", "--json"], {
        env: { TEST_PG_SCHEMA_OWNER_URL: managementUrl },
      });
      assert.equal(migrated.status, 0, `attempt ${attempt}: ${migrated.stdout}\n${migrated.stderr}`);
      const receipt = JSON.parse(migrated.stdout.trim()) as Record<string, unknown>;
      assert.equal(receipt.ok, true);
      assert.equal(receipt.effectiveSchemaOwner, roles.schemaOwner);
      assert.equal(receipt.migrationRequired, false);
    }

    const verifyAfter = runCli(distCliEntry, ["migrate", "pg", "--check", "--url", managementUrl, "--json"]);
    assert.equal(verifyAfter.status, 0, `${verifyAfter.stdout}\n${verifyAfter.stderr}`);

    // 3. RepoCell now attaches as least-privilege ha_runtime and executes task + blob writes with zero errors.
    const binding = withPolicyGroup(
      { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const },
      "maintainer",
    );
    cell = await openBootstrappedRepoCell(cellInput);
    const created = await cell.run(
      { kind: "task-create", taskId: "task-post-migrate", title: "Post-migration PG task", riskTier: "low" },
      binding,
    );
    assert.equal(created.outcome, "applied");
    const docPath = path.join(repoDir, "harness/notes/migrated.md");
    mkdirSync(path.dirname(docPath), { recursive: true });
    writeFileSync(docPath, "verified inline pg blob after ha migrate pg\n");
    const docAccepted = await cell.run({ kind: "doc-submit", paths: ["notes/migrated.md"] }, binding);
    assert.equal(docAccepted.outcome, "applied");
  } finally {
    await cell?.close();
    await fixture.close();
    removeTempRepository(sandboxRoot);
  }
});
