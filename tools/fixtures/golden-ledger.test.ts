// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanupGoldenLedgerTemplates, cloneGoldenGitRepo, cloneGoldenLedgerRepo } from "./golden-ledger.ts";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import { makeTaskProjection } from "../../packages/storage/src/projection/rebuildable-task-projection.ts";
import { removeTempRepository } from "./remove-temp-repository.ts";

test("golden-ledger clones git repos and SQLite ledgers cleanly via CoW without re-running DDL", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-golden-test-"));
  t.after(() => {
    removeTempRepository(root);
    cleanupGoldenLedgerTemplates();
  });

  const storeRepo = path.join(root, "store");
  cloneGoldenGitRepo(storeRepo, { variant: "store" });
  assert.equal(existsSync(path.join(storeRepo, ".git")), true);
  assert.equal(existsSync(path.join(storeRepo, "harness/.gitattributes")), true);
  const head = execFileSync("git", ["-C", storeRepo, "log", "-1", "--pretty=%s"], { encoding: "utf8" }).trim();
  assert.equal(head, "base");

  const ledgerRepo = path.join(root, "ledger-repo");
  cloneGoldenLedgerRepo(ledgerRepo, "repo-alpha", { variant: "ingress" });
  assert.equal(existsSync(path.join(ledgerRepo, "harness/harness.yaml")), true);

  const store = makeSqliteTaskEventStore({
    repoId: "repo-alpha",
    rootDir: ledgerRepo,
    generation: 3,
  });
  const proj = makeTaskProjection({
    repoId: "repo-alpha",
    rootDir: ledgerRepo,
    eventStore: store,
  });
  assert.equal(store.currentCut().repoId, "repo-alpha");
  assert.equal(store.read().revision, 0);
  assert.equal(proj.readTaskExists("nonexistent"), false);
  await store.drain();
});
