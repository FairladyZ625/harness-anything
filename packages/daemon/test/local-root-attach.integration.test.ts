// harness-test-tier: integration
// Attaching a repository whose layout.localRoot is not `.harness` must keep every local ledger
// artifact under that root: no code may recreate the default `.harness` directory.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { initRepo } from "./task-surface.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "person-local-root" }, executor: null } as const;

function entries(directory: string): readonly string[] {
  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

test("attach and write a task under a renamed local root without creating .harness", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-local-root-attach-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness.nosync\n",
    );
    const layout = resolveHarnessLayout(rootDir);
    assert.equal(layout.localRoot, path.join(rootDir, ".harness.nosync"));

    cell = await openRepoCell({
      repoId: workspaceId("local-root"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "local-root-test",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const created = await cell.run(
      {
        kind: "task-create",
        taskId: "task_local_root",
        title: "Renamed local root",
        presetId: "standard-task",
        taskClass: "standard",
      },
      binding,
    );
    assert.equal(created.status, "accepted_durable", JSON.stringify(created));
    await waitForFixturePublication(cell, String(created.opId), binding);

    assert.deepEqual(entries(path.join(rootDir, ".harness")), []);
    assert.equal(existsSync(path.join(rootDir, ".harness")), false);
    assert.equal(existsSync(defaultLifecycleTaskProjectionPath(rootDir)), true);
    assert.equal(existsSync(path.join(layout.localRoot, "store")), true);
    assert.equal(existsSync(path.join(rootDir, ".harness", "cache", "task.sqlite")), false);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});
