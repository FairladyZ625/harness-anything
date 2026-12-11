// harness-test-tier: integration
import test from "node:test";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import { assertDossierRepoCell } from "./fixtures/dossier-repo-cell.ts";
import { assertRepoCellStorage } from "./repo-cell-storage.fixture.ts";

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
