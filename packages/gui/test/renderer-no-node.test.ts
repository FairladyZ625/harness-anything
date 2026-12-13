// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { rendererCapabilityModel, rendererNavigation } from "../src/index.ts";

// harness-contract: gui.renderer-no-privileges
test("renderer model has no Node or Electron privileged surface", () => {
  assert.equal(rendererCapabilityModel.nodeGlobalsAvailable, false);
  assert.equal(rendererCapabilityModel.privilegedModulesAvailable, false);
  assert.equal(rendererCapabilityModel.receivesOnlyPreloadData, true);
  assert.deepEqual(
    rendererNavigation.map((item) => item.id),
    ["workspace", "board", "list", "detail", "doc-viewer", "review-queue", "execution-evidence", "graph"],
  );
});
