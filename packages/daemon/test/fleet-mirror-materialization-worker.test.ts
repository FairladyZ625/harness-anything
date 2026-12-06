// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { applyFleetMirrorCutInWorker } from "../src/daemon-host/fleet-mirror-materialization-worker.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("replica-confirmed mirror work runs through a worker and preserves no-view outcome", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-mirror-worker-"));
  try {
    const result = await applyFleetMirrorCutInWorker({
      viewRoot: path.join(root, "view"),
      repoId: "worker-test-repo",
      workspaceRoot: path.join(root, "workspace"),
    });
    assert.equal(result.outcome, "no_view");
    const pullResult = await applyFleetMirrorCutInWorker({
      viewRoot: path.join(root, "view"),
      repoId: "worker-test-repo",
      workspaceRoot: path.join(root, "workspace"),
      trigger: "pull",
      viewId: "node-1",
    });
    assert.equal(pullResult.outcome, "no_view");
  } finally {
    removeTempRepository(root);
  }
});
