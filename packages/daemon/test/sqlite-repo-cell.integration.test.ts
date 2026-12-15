// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { WRITE_RECEIPT_SCHEMA } from "@harness-anything/kernel/internal/domain/receipt-domain-registry";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { validateWriteReceipt } from "../../kernel/test/contracts/receipt-acceptance.fixtures.ts";
import { openSqliteEventStore } from "../../storage/src/store/sqlite-event-store.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { assertDossierRepoCell } from "./fixtures/dossier-repo-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { reproduceRegistrySqliteRestart } from "./registry-wal-restart.repro.mjs";
import { assertRepoCellStorage } from "./repo-cell-storage.fixture.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { initRepo as initRepo_2 } from "./task-surface.fixtures.ts";

// --- Original host: sqlite-repo-cell.integration.test.ts ---
describe("sqlite-repo-cell", () => {
  test("SQLite dossier synthesis shares a fence, validates content, and survives reopen", async () => {
    await withTempStoreAsync((root) => assertDossierRepoCell(root, { backend: "sqlite" }));
  });

  test("sqlite RepoCell writes, restarts and restores canonical documents", async () => {
    await withTempStoreAsync(async (root) => {
      mkdirSync(join(root, "repository"), { recursive: true });
      initRepo(join(root, "repository"));
      await assertRepoCellStorage(join(root, "repository"), { backend: "sqlite" });
    });
  });
});

// --- Consolidated from sqlite-shadow.integration.test.ts ---
describe("sqlite-shadow", () => {
  function assertValidWriteReceipt(value: unknown): void {
    assert.equal(typeof value, "object");
    assert.notEqual(value, null);
    const allowed = new Set([...WRITE_RECEIPT_SCHEMA.required, ...WRITE_RECEIPT_SCHEMA.optional]),
      receipt = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(([key]) => allowed.has(key)),
      );
    assert.deepEqual(validateWriteReceipt(receipt), []);
  }

  test("RepoCell accepts in SQLite before independently verified Git and worktree followers", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-sqlite-accept-repo-cell-")),
      rootDir = path.join(parent, "repo"),
      repoId = workspaceId("sqlite-accept-repo-cell");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    let failWorktree = true;
    mkdirSync(rootDir);
    initRepo(rootDir);
    try {
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "sqlite-accept-writer",
        killpoint: (point) => {
          if (failWorktree && point === "before_worktree_rename")
            throw new Error("simulated worktree follower failure");
        },
      });
      const before = makeTaskEventReader({ repoId, rootDir }).read().revision,
        accepted = await cell.run(
          { kind: "task-create", taskId: "task-sqlite-accept", title: "SQLite accept" },
          withPolicyGroup(
            {
              actor: { principal: { personId: "sqlite-accept-owner" }, executor: null },
              source: "local",
            },
            "admin",
          ),
        );

      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      assert.equal(accepted.status, "accepted_durable");
      assert.equal(accepted.acceptance?.storage, "sqlite");
      assert.equal(accepted.acceptance?.durability, "local_fsync");
      assert.equal(accepted.acceptance?.revisionFrom, before + 1);
      assert.equal(accepted.acceptance?.revisionTo, before + 1);
      assert.deepEqual(accepted.acceptance?.memberOpIds, [accepted.opId]);
      assertValidWriteReceipt(accepted);

      const reader = makeTaskEventReader({ repoId, rootDir });
      try {
        assert.equal(reader.read().revision, before + 1);
        assert.equal(reader.readCommandOutcome(accepted.opId)?.status, "accepted_durable");
      } finally {
        await reader.drain();
      }

      const settled = await cell.run(
        {
          kind: "receipt-show",
          opId: accepted.opId,
          waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
          timeoutMs: 5_000,
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "sqlite-accept-owner" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(settled.wait?.state, "timed_out", JSON.stringify(settled));
      assert.deepEqual(settled.wait?.unsatisfied, ["worktree_visible"]);
      assert.equal(settled.git.state, "verified");
      assert.equal(settled.worktree.state, "pending");
      assert.equal(settled.replica.state, "not_configured");
      failWorktree = false;
      const manifest = JSON.parse(
        execFileSync("git", ["-C", rootDir, "show", "HEAD:harness/events/segments/manifest.json"], {
          encoding: "utf8",
        }),
      ) as {
        readonly generation: number;
        readonly cut: { readonly repoId: string; readonly revision: number; readonly headDigest: string };
      };
      assert.equal(manifest.generation, 3);
      assert.equal(manifest.cut.repoId, settled.acceptance?.cut.repoId);
      assert.equal(manifest.cut.revision, settled.acceptance?.cut.revision);
      assert.equal(manifest.cut.headDigest, settled.acceptance?.cut.headDigest);
      assert.equal(existsSync(path.join(rootDir, "harness/events/head.json")), false);
    } finally {
      await cell?.close();
      removeTempRepository(parent);
    }
  });
});

// --- Consolidated from registry-wal-restart.integration.test.ts ---
describe("registry-wal-restart", () => {
  for (const arm of ["graceful-stop", "sigkill"] as const) {
    test(`daemon preserves acknowledged SQLite writes after ${arm}`, async () => {
      const fixtureRoot = mkdtempSync(path.join(tmpdir(), `ha-registry-wal-test-${arm}-`));
      try {
        const result = await reproduceRegistrySqliteRestart(arm, { fixtureRoot });
        process.stdout.write(`[registry-wal-restart:${arm}] ${JSON.stringify(result)}\n`);
        assert.equal(result.before.registrySchema, "harness-daemon-registry/v2");
        assert.equal(result.before.receipts.taskReceipt.outcome, "applied");
        assert.equal(result.before.receipts.taskReceipt.status, "accepted_durable");
        assert.equal(result.before.receipts.factReceipt.outcome, "applied");
        assert.equal(result.before.receipts.factReceipt.status, "accepted_durable");
        assert.equal(result.after.registrySchema, "harness-daemon-registry/v2");
        assert.equal(result.after.canonicalEventHead, result.before.canonicalEventHead);
        assert.equal(result.after.eventDigest, result.before.eventDigest);
        assert.equal(result.after.taskPackageExists, true);
        assert.equal(result.after.taskId, result.after.expectedTaskId);
        assert.equal(result.after.factId, result.after.expectedFactId);
      } finally {
        removeTempRepository(fixtureRoot);
      }
    });
  }
});

// --- Consolidated from storage-migration-action.integration.test.ts ---
describe("storage-migration-action", () => {
  test("storage migration is authorized at the current cut before opening locations and runs through the writer", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-migrate-action-")),
      sourceRoot = path.join(root, "source"),
      targetRoot = path.join(root, "target"),
      repoId = workspaceId("migration-action"),
      scope = { tenantId: "migration", projectId: "action", policyEpoch: 0, readers: [] },
      actor = { principal: { personId: "person-migration-admin" }, executor: null } as const;
    mkdirSync(sourceRoot);
    mkdirSync(targetRoot);
    initRepo_2(sourceRoot);
    initRepo_2(targetRoot);
    const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(sourceRoot), ownerId: "migration-action" });
    try {
      const action = {
        kind: "migrate-storage",
        from: "sqlite",
        to: "sqlite",
        sourceLocation: "source.json",
        targetLocation: "target.json",
        runId: "action-switch",
        exportDirectory: path.join(root, "export"),
        mode: "migrate",
      };
      const denied = await cell.run(
        action,
        withPolicyGroup(
          { actor: { ...actor, principal: { personId: "person-migration-contributor" } }, source: "local" },
          "contributor",
        ),
      );
      assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
      assert.equal(denied.acceptance, null);
      for (const [file, rootDir] of [
        ["source.json", sourceRoot],
        ["target.json", targetRoot],
      ]) {
        writeFileSync(path.join(sourceRoot, file!), JSON.stringify({ rootDir, storage: { backend: "sqlite", scope } }));
      }
      const allowed = await cell.run(action, withPolicyGroup({ actor, source: "local" }, "admin"));
      assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));
      assert.equal(JSON.parse(String(allowed.evidence)).phase, "target_activated");
      const oldWriter = openSqliteEventStore({ repoId, rootInput: sourceRoot });
      try {
        assert.throws(
          () => oldWriter.claimWriter({ repoId, holder: "stale", epoch: 9999 }),
          /storage_migration_read_only/,
        );
      } finally {
        oldWriter.close();
      }
      const freshWriter = makeTaskEventStore({ repoId, rootDir: targetRoot });
      assert.ok(freshWriter.currentCut().revision > 0);
      await freshWriter.drain();
    } finally {
      await cell.close();
      removeTempRepository(root);
    }
  });
});

// --- Consolidated from temp-fixture-cleanup.integration.test.ts ---
describe("temp-fixture-cleanup", () => {
  const gateFixture = pathToFileURL(path.resolve(import.meta.dirname, "../../../tools/gates/test/helpers.mjs")).href,
    keycloakFixture = pathToFileURL(path.join(import.meta.dirname, "keycloak.fixtures.ts")).href;

  for (const outcome of ["normal", "failure", "timeout"] as const) {
    test(`temporary fixture directories are released after ${outcome}`, (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-cleanup-control-")),
        temporary = path.join(root, "temporary"),
        script = path.join(root, "control.test.mjs");
      t.after(() => removeTempRepository(root));
      mkdirSync(temporary);
      writeFileSync(
        script,
        `import test from "node:test";
  import { makeRepo } from ${JSON.stringify(gateFixture)};
  import { keycloakUserRoot } from ${JSON.stringify(keycloakFixture)};
  test("cleanup control", { timeout: 50 }, async (t) => {
    makeRepo({ "fixture.txt": "fixture" });
    const user = keycloakUserRoot();
    t.after(user.cleanup);
    console.log("fixtures-created");
    if (${JSON.stringify(outcome)} === "failure") throw new Error("intentional cleanup failure");
    if (${JSON.stringify(outcome)} === "timeout") {
      const timer = setInterval(() => {}, 1000);
      t.after(() => clearInterval(timer));
      await new Promise(() => {});
    }
  });
  `,
      );
      const env = { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, ["--test", script], {
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      console.log(result.stdout, result.stderr);
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.match(result.stdout, /fixtures-created/u);
      assert.equal(result.status, outcome === "normal" ? 0 : 1, result.stdout + result.stderr);
      if (outcome === "failure") assert.match(result.stdout, /intentional cleanup failure/u);
      if (outcome === "timeout") assert.match(result.stdout, /test timed out after 50ms/u);
      const remaining = readdirSync(temporary);
      console.log(`cleanup-count outcome=${outcome} before=0 after=${remaining.length}`);
      assert.deepEqual(remaining, []);
    });
  }
});

// --- Consolidated from temp-fixture-storage-cleanup.integration.test.ts ---
describe("temp-fixture-storage-cleanup", () => {
  test("temporary repository removal closes its SQLite owners and leaves sibling owners open", (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-storage-cleanup-"));
    t.after(() => removeTempRepository(rootDir));
    const sibling = mkdtempSync(`${rootDir}-sibling-`);
    t.after(() => removeTempRepository(sibling));
    const repository = path.join(rootDir, "repo");
    mkdirSync(repository);
    activateEmptyCanonicalGeneration({ repoId: "storage-cleanup", rootInput: repository });
    activateEmptyCanonicalGeneration({ repoId: "storage-sibling", rootInput: sibling });
    const eventStore = makeTaskEventReader({ repoId: "storage-cleanup", rootDir: repository });
    const secondReader = makeTaskEventReader({ repoId: "storage-cleanup", rootDir: repository });
    const projection = makeTaskProjection({ rootDir: repository, eventStore });
    const siblingReader = makeTaskEventReader({ repoId: "storage-sibling", rootDir: sibling });
    projection.readCut();

    removeTempRepository(rootDir);

    assert.equal(existsSync(rootDir), false);
    assert.throws(() => eventStore.readHead(), { code: "ERR_INVALID_STATE" });
    assert.throws(() => secondReader.readHead(), { code: "ERR_INVALID_STATE" });
    assert.equal(siblingReader.readHead(), null);
  });
});
