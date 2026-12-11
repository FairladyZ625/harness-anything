// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import {
  registerSqlBackendAdapters,
  requireSqlTaskQueryReader,
  type SqlTaskQueryReaderOpener,
} from "../src/sql-backend-adapters.ts";

// dec_04A9211B073F29F0FC1E1CA573 CH2: PostgreSQL adapter registration binds the reader port.
test("PostgreSQL adapter registration binds the query reader port", () => {
  const common: SqlTaskQueryReaderOpener = () => {
      throw new Error("not invoked");
    },
    pg: SqlTaskQueryReaderOpener = () => {
      throw new Error("not invoked");
    };
  registerSqlBackendAdapters({ createSqlTaskQueryReader: common });
  assert.equal(requireSqlTaskQueryReader("postgres"), common);
  registerSqlBackendAdapters({ createSqlTaskQueryReader: pg }, "postgres");
  assert.equal(requireSqlTaskQueryReader("postgres"), pg);
});
