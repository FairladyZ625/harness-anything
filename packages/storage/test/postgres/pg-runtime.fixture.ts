import { Pool } from "pg";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { randomUUID } from "node:crypto";
import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";
import { POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS, POSTGRES_EVENT_LEDGER_TABLES } from "../../src/postgres/index.ts";
import { ensurePgProjectionSchema, grantPgProjectionRuntimeAccess } from "../../src/pg/index.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "../../src/postgres/scope-schema.ts";

export async function pgRuntimeFixture() {
  const started = performance.now(),
    fixture = await startManagedPostgresFixture(),
    migrationStarted = performance.now(),
    password = randomUUID().replaceAll("-", ""),
    { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT;
  try {
    // This cluster is private and empty. Use the production offline DDL mode so
    // all schema statements share one commit and SET ROLE stays on one connection.
    await withPostgresTransaction(fixture.adminPool, async (client) => {
      await client.query(`CREATE ROLE "${roles.schemaOwner}" ${roleAttributes.schemaOwner}`);
      await client.query(`CREATE ROLE "${roles.runtime}" ${roleAttributes.runtime} PASSWORD '${password}'`);
      await client.query(`CREATE ROLE "${roles.migration}" ${roleAttributes.migration}`);
      await client.query(`GRANT pg_read_all_stats TO "${roles.schemaOwner}" WITH INHERIT TRUE`);
      await client.query(`GRANT CREATE ON SCHEMA public TO "${roles.schemaOwner}"`);
      await client.query(`SET LOCAL ROLE "${roles.schemaOwner}"`);
      for (const statement of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(statement);
      await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
      await client.query("RESET ROLE");
      await grantPgProjectionRuntimeAccess(client);
      for (const table of POSTGRES_EVENT_LEDGER_TABLES)
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${roles.runtime}"`);
    });
    const connectionString = `postgres://${roles.runtime}:${password}@127.0.0.1:${fixture.port}/postgres`;
    return {
      ...fixture,
      startupMs: migrationStarted - started,
      migrationMs: performance.now() - migrationStarted,
      connectionString,
      managementConnectionString: `postgres://postgres@127.0.0.1:${fixture.port}/postgres`,
      pool: new Pool({ connectionString, max: 2 }),
    };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}
