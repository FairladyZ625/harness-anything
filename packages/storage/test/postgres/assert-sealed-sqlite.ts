import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sqliteDatabasePath } from "../../src/store/sqlite-ledger-layout.ts";

export function assertSealedSqlite(filePath: string): void {
  assert.equal(existsSync(filePath), true);
  assert.equal(existsSync(`${filePath}-wal`), false);
  assert.equal(existsSync(`${filePath}-shm`), false);
  const database = new DatabaseSync(sqliteDatabasePath(filePath), { readOnly: true });
  try {
    assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    assert.equal(database.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally {
    database.close();
  }
}
