// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { renderCliReceipt } from "@harness-anything/cli/internal/cli/receipt-render-registry";
import { dualSyncFixture } from "./fleet-dual-sync.fixture.ts";

test("edge doc sync gives the artifact add command for a new file in a slugged task package", async (t) => {
  const fixture = await dualSyncFixture();
  t.after(() => fixture.close());
  const { taskId, packagePath } = await fixture.createTask("node-one", "task-rework", "CEO notes"),
    other = await fixture.createTask("node-one", "task-other", "Other package"),
    destination = "artifacts/notes/rework request.md",
    logical = `${packagePath}/${destination}`,
    source = `harness/${logical}`;
  // A multi-package doc submit cannot name one execution. Artifact add can name the held task.
  const started = await fixture.edgeTask("node-one", { kind: "task-start", taskId, executionId: "exec-rework" });
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  const otherPath = `${other.packagePath}/artifacts/other.md`;
  fixture.writeWorktree("node-one", otherPath, "# Other\n");
  fixture.writeWorktree("node-one", logical, "# Rework\n");
  const refused = await fixture.edgeTask("node-one", {
    kind: "doc-submit",
    paths: [source, `harness/${otherPath}`],
    pathCoordinate: "workspace",
  });
  assert.equal(refused.code, "task_docs_require_task_command", JSON.stringify(refused));
  const rendered = renderCliReceipt(refused).text,
    command = `ha task artifact add ${taskId} --source '${source}' --destination '${destination}'`;
  assert.ok(rendered.includes(command), rendered);
  assert.ok(
    rendered.includes(
      `ha task artifact add ${other.taskId} --source harness/${otherPath} --destination artifacts/other.md`,
    ),
    rendered,
  );
  assert.match(rendered, /write lease/u);
  const parsed = parseThinCommand(
    ["task", "artifact", "add", taskId, "--source", source, "--destination", destination],
    fixture.channel("node-one").workspaceRoot,
  );
  assert.ok(parsed.ok);
  const added = await fixture.edgeTask("node-one", {
    ...parsed.command.action,
    pathCoordinate: parsed.command.pathCoordinate,
  });
  assert.equal(added.outcome, "applied", JSON.stringify(added));
  await fixture.waitPublished(String(added.opId));
  const shown = await fixture.centerRun({ kind: "doc-show", path: logical });
  assert.equal(shown.evidence, "# Rework\n");
});
