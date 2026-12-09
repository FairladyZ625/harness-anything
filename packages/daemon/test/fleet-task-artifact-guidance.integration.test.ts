// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { renderCliReceipt } from "@harness-anything/cli/internal/cli/receipt-render-registry";
import { dualSyncFixture } from "./fleet-dual-sync.fixture.ts";

test("edge doc sync gives the artifact add command for a new file in a slugged task package", async (t) => {
  const fixture = await dualSyncFixture();
  t.after(() => fixture.close());
  const { taskId, packagePath } = await fixture.createTask("node-one", "task-rework", "CEO notes"),
    destination = "artifacts/notes/rework request.md",
    logical = `${packagePath}/${destination}`,
    source = `harness/${logical}`;
  fixture.writeWorktree("node-one", logical, "# Rework\n");
  const refused = await fixture.edgeTask("node-one", {
    kind: "doc-submit",
    paths: [source],
    pathCoordinate: "workspace",
  });
  assert.equal(refused.code, "task_docs_require_task_command", JSON.stringify(refused));
  const rendered = renderCliReceipt(refused).text,
    command = `ha task artifact add ${taskId} --source '${source}' --destination '${destination}'`;
  assert.ok(rendered.includes(command), rendered);
  assert.doesNotMatch(rendered, /ha task start/u);
});
