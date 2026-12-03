// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { archivedSubmissionArtifactReadViolations } from "./archived-submission-artifact-read-contract.mjs";

test("an archiveOnComplete preset without a submission-artifact read test fails the contract", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-archive-read-contract-"));
  try {
    const presetDir = path.join(root, "packages", "preset", "assets", "fixture", "presets", "orphan");
    mkdirSync(presetDir, { recursive: true });
    writeFileSync(
      path.join(presetDir, "preset.json"),
      JSON.stringify({ id: "orphan-archive", profiles: [{ id: "baseline", archiveOnComplete: true }] }),
    );
    const idleDir = path.join(root, "packages", "preset", "assets", "fixture", "presets", "idle");
    mkdirSync(idleDir, { recursive: true });
    writeFileSync(
      path.join(idleDir, "preset.json"),
      JSON.stringify({ id: "idle-preset", profiles: [{ id: "baseline" }] }),
    );
    const missing = archivedSubmissionArtifactReadViolations(root);
    assert.equal(missing.length, 1, missing.join("\n"));
    assert.match(missing[0], /orphan-archive/);
    assert.doesNotMatch(missing[0], /idle-preset/);

    const testDir = path.join(root, "packages", "daemon", "test");
    mkdirSync(testDir, { recursive: true });
    const testFile = path.join(testDir, "orphan-archive.test.ts");
    writeFileSync(testFile, "// archived-submission-artifact-read:orphan-archive\n");
    const markerOnly = archivedSubmissionArtifactReadViolations(root);
    assert.equal(markerOnly.length, 1, markerOnly.join("\n"));
    writeFileSync(
      testFile,
      '// archived-submission-artifact-read:orphan-archive\ncell.read("repo.tasks.submissionArtifacts.read")\n',
    );
    assert.deepEqual(archivedSubmissionArtifactReadViolations(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
