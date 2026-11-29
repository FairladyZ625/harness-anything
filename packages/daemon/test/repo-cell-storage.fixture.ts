import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { validateReceiptAcceptance } from "@harness-anything/kernel";
import type { StorageBackendConfig } from "@harness-anything/storage";
import { openBootstrappedRepoCell } from "./repo-settings.fixture.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell-types.ts";

/** Same daemon behavior, irrespective of physical storage. */
export async function assertRepoCellStorage(rootDir: string, storage: StorageBackendConfig): Promise<void> {
  const expectedAcceptanceStorage = (storage.backend ?? "sqlite") === "sqlite" ? "sqlite" : "postgres";
  const binding = withPolicyGroup(
    { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const },
    "maintainer",
  );
  mkdirSync(rootDir, { recursive: true });
  const input = {
    rootDir: canonicalRoot(rootDir),
    repoId: workspaceId("storage-cell"),
    ownerId: "storage-center",
    storage,
  };
  let cell: RepoCell | undefined;
  try {
    cell = await openBootstrappedRepoCell(input);
    const created = await cell.run(
      { kind: "task-create", taskId: "task-pg-cell", title: "PG daemon task", riskTier: "low" },
      binding,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    assert.equal(created.status, "accepted_durable", JSON.stringify(created));
    assert.equal(created.acceptance?.storage, expectedAcceptanceStorage, JSON.stringify(created));
    assert.deepEqual(validateReceiptAcceptance(created as unknown as Record<string, unknown>), []);
    const read = await cell.run({ kind: "task-show", taskId: "task-pg-cell" }, binding);
    assert.equal(read.outcome, "applied", JSON.stringify(read));
    await cell.close();
    cell = undefined;
    cell = await openBootstrappedRepoCell(input);
    const reread = await cell.run({ kind: "task-show", taskId: "task-pg-cell" }, binding);
    assert.equal(reread.outcome, "applied", JSON.stringify(reread));
    const note = path.join(rootDir, "harness/notes/restore.md");
    mkdirSync(path.dirname(note), { recursive: true });
    writeFileSync(note, "canonical note\n");
    const accepted = await cell.run({ kind: "doc-submit", paths: ["notes/restore.md"] }, binding);
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));
    assert.equal(accepted.acceptance?.storage, expectedAcceptanceStorage, JSON.stringify(accepted));
    assert.deepEqual(validateReceiptAcceptance(accepted as unknown as Record<string, unknown>), []);
    await cell.settlePendingMaterialization("PG named restoration fixture");
    writeFileSync(note, "local draft\n");
    await cell.run({ kind: "doc-materialize", paths: [] }, binding);
    assert.equal(readFileSync(note, "utf8"), "local draft\n", "a bare preview never overwrites local work");
    const restored = await cell.run({ kind: "doc-materialize", paths: ["notes/restore.md"] }, binding),
      report = JSON.parse(String(restored.evidence).slice("doc-materialize:".length));
    assert.equal(restored.outcome, "applied", JSON.stringify(restored));
    assert.equal(readFileSync(note, "utf8"), "canonical note\n");
    assert.equal(report.settlements[0].action, "overwrite");
    assert.equal(readFileSync(path.join(rootDir, report.settlements[0].copy), "utf8"), "local draft\n");
  } finally {
    await cell?.close();
  }
}
