// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  discardOwnedClaims,
  reclaimConsumedClaims,
  type FleetLeaseClaimsContext,
} from "../src/daemon-host/fleet/center-lease-claims.ts";
import { FleetFault, type State, type Upload } from "../src/daemon-host/fleet/center-types.ts";

function blob(seed: string) {
  return {
    sha256: seed.padEnd(64, "a").slice(0, 64),
    size: 16,
    mediaType: "text/plain",
  };
}

function stagedUpload(nodeId: string, repoId: string, uploadId: string): Upload {
  const content = blob(uploadId);
  return {
    nodeId,
    repoId,
    content,
    descriptor: { ref: `doc-sync-claims/${uploadId}`, ...content },
  };
}

function pendingUpload(nodeId: string, repoId: string, uploadId: string): Upload {
  return {
    nodeId,
    repoId,
    content: blob(uploadId),
    descriptor: null,
  };
}

function createClaimsHarness(
  t: test.TestContext,
  uploads: Record<string, Upload>,
  options: {
    readonly claimsDirName?: string;
    readonly createClaimsDir?: boolean;
    readonly safeLocalOverride?: (repoId: string, child: string) => string;
  } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-lease-claims-"));
  t.after(() => removeTempRepository(root));
  const claimsDir = path.join(root, options.claimsDirName ?? "doc-sync-claims");
  const partsDir = path.join(root, "fleet-uploads");
  if (options.createClaimsDir !== false) mkdirSync(claimsDir, { recursive: true });
  mkdirSync(partsDir, { recursive: true });

  const state: State = { uploads };
  const claimGenerations: Record<string, number> = {};
  for (const [uploadId, upload] of Object.entries(uploads)) {
    if (upload.descriptor) claimGenerations[uploadId] = 1;
  }
  const safeLocalCalls: { repoId: string; child: string }[] = [];
  let persistCalls = 0;

  const context: FleetLeaseClaimsContext = {
    state,
    claimGenerations,
    FleetFault,
    persist: () => {
      persistCalls += 1;
    },
    safeLocal: (repoId, child) => {
      safeLocalCalls.push({ repoId, child });
      if (options.safeLocalOverride) return options.safeLocalOverride(repoId, child);
      return child === "doc-sync-claims" ? claimsDir : partsDir;
    },
    uploadPath: (uploadId) => path.join(partsDir, `${uploadId}.part`),
  };

  return {
    root,
    claimsDir,
    partsDir,
    state,
    claimGenerations,
    context,
    safeLocalCalls,
    persistCalls: () => persistCalls,
  };
}

test("reclaimConsumedClaims resolves safeLocal once for 200 staged uploads and reclaims only consumed claims", (t) => {
  const uploads: Record<string, Upload> = {
    "pending-target": pendingUpload("node-1", "repo-target", "pending-target"),
    "staged-other-repo": stagedUpload("node-1", "repo-other", "staged-other-repo"),
  };
  for (let index = 0; index < 200; index += 1) {
    uploads[`u-${index}`] = stagedUpload("node-1", "repo-target", `u-${index}`);
  }
  const harness = createClaimsHarness(t, uploads);
  for (let index = 0; index < 200; index += 1) {
    if (index % 2 === 0) writeFileSync(path.join(harness.claimsDir, `u-${index}`), "staged");
  }

  reclaimConsumedClaims(harness.context, "repo-target");

  assert.equal(harness.safeLocalCalls.length, 1);
  assert.deepEqual(harness.safeLocalCalls[0], { repoId: "repo-target", child: "doc-sync-claims" });
  assert.equal(harness.persistCalls(), 1);
  for (let index = 0; index < 200; index += 1) {
    const id = `u-${index}`;
    if (index % 2 === 0) {
      assert.ok(Object.hasOwn(harness.state.uploads, id), `still-staged ${id} must remain`);
      assert.equal(harness.claimGenerations[id], 1);
    } else {
      assert.equal(Object.hasOwn(harness.state.uploads, id), false, `consumed ${id} must be removed`);
      assert.equal(Object.hasOwn(harness.claimGenerations, id), false);
    }
  }
  assert.ok(Object.hasOwn(harness.state.uploads, "pending-target"));
  assert.ok(Object.hasOwn(harness.state.uploads, "staged-other-repo"));
});

test("reclaimConsumedClaims skips persist when all staged uploads still exist on disk", (t) => {
  const uploads: Record<string, Upload> = {};
  for (let index = 0; index < 20; index += 1) {
    uploads[`keep-${index}`] = stagedUpload("node-1", "repo-target", `keep-${index}`);
  }
  const harness = createClaimsHarness(t, uploads);
  for (let index = 0; index < 20; index += 1) {
    writeFileSync(path.join(harness.claimsDir, `keep-${index}`), "staged");
  }

  reclaimConsumedClaims(harness.context, "repo-target");

  assert.equal(harness.safeLocalCalls.length, 1);
  assert.equal(harness.persistCalls(), 0);
  assert.equal(Object.keys(harness.state.uploads).length, 20);
});

test("reclaimConsumedClaims returns early with zero safeLocal and persist calls when repo has no staged uploads", (t) => {
  const emptyHarness = createClaimsHarness(t, {});
  reclaimConsumedClaims(emptyHarness.context, "repo-target");
  assert.equal(emptyHarness.safeLocalCalls.length, 0);
  assert.equal(emptyHarness.persistCalls(), 0);

  const nonStagedHarness = createClaimsHarness(t, {
    "pending-1": pendingUpload("node-1", "repo-target", "pending-1"),
    "other-1": stagedUpload("node-1", "repo-other", "other-1"),
  });
  reclaimConsumedClaims(nonStagedHarness.context, "repo-target");
  assert.equal(nonStagedHarness.safeLocalCalls.length, 0);
  assert.equal(nonStagedHarness.persistCalls(), 0);
  assert.equal(Object.keys(nonStagedHarness.state.uploads).length, 2);
});

test("reclaimConsumedClaims treats missing claims directory (ENOENT) as empty and propagates ENOTDIR", (t) => {
  const missingHarness = createClaimsHarness(
    t,
    {
      "staged-1": stagedUpload("node-1", "repo-target", "staged-1"),
      "staged-2": stagedUpload("node-1", "repo-target", "staged-2"),
      "pending-1": pendingUpload("node-1", "repo-target", "pending-1"),
      "other-1": stagedUpload("node-1", "repo-other", "other-1"),
    },
    { createClaimsDir: false },
  );

  reclaimConsumedClaims(missingHarness.context, "repo-target");

  assert.equal(missingHarness.safeLocalCalls.length, 1);
  assert.equal(missingHarness.persistCalls(), 1);
  assert.deepEqual(Object.keys(missingHarness.state.uploads).sort(), ["other-1", "pending-1"]);

  const notDirHarness = createClaimsHarness(
    t,
    {
      "staged-file": stagedUpload("node-1", "repo-target", "staged-file"),
    },
    { createClaimsDir: false },
  );
  writeFileSync(notDirHarness.claimsDir, "not-a-directory");

  assert.throws(() => reclaimConsumedClaims(notDirHarness.context, "repo-target"), { code: "ENOTDIR" });
  assert.equal(notDirHarness.persistCalls(), 0);
  assert.ok(Object.hasOwn(notDirHarness.state.uploads, "staged-file"));
});

test("reclaimConsumedClaims propagates unsafe_staging without removing any upload metadata", (t) => {
  const harness = createClaimsHarness(
    t,
    {
      "staged-1": stagedUpload("node-1", "repo-target", "staged-1"),
      "staged-2": stagedUpload("node-1", "repo-target", "staged-2"),
    },
    {
      safeLocalOverride: () => {
        throw new FleetFault("unsafe_staging", "Fleet staging cannot traverse a symbolic link.");
      },
    },
  );

  assert.throws(
    () => reclaimConsumedClaims(harness.context, "repo-target"),
    (error: unknown) => error instanceof FleetFault && error.code === "unsafe_staging",
  );
  assert.equal(harness.safeLocalCalls.length, 1);
  assert.equal(harness.persistCalls(), 0);
  assert.deepEqual(Object.keys(harness.state.uploads).sort(), ["staged-1", "staged-2"]);
  assert.equal(harness.claimGenerations["staged-1"], 1);
});

test("discardOwnedClaims resolves safeLocal once per batch instead of once per matched upload", (t) => {
  const uploads: Record<string, Upload> = {};
  const changes: { candidate: { ref: string } }[] = [];
  for (let index = 0; index < 20; index += 1) {
    const id = `batch-${index}`;
    uploads[id] = stagedUpload("node-1", "repo-target", id);
    changes.push({ candidate: { ref: `doc-sync-claims/${id}` } });
  }
  uploads["other-node"] = stagedUpload("node-2", "repo-target", "other-node");
  const harness = createClaimsHarness(t, uploads);
  for (let index = 0; index < 20; index += 1) {
    writeFileSync(path.join(harness.claimsDir, `batch-${index}`), "claim");
    writeFileSync(path.join(harness.partsDir, `batch-${index}.part`), "part");
  }

  discardOwnedClaims(harness.context, "node-1", "repo-target", changes);

  assert.equal(harness.safeLocalCalls.length, 1);
  assert.equal(harness.persistCalls(), 1);
  assert.deepEqual(Object.keys(harness.state.uploads), ["other-node"]);
  for (let index = 0; index < 20; index += 1) {
    assert.equal(existsSync(path.join(harness.claimsDir, `batch-${index}`)), false);
    assert.equal(existsSync(path.join(harness.partsDir, `batch-${index}.part`)), false);
  }
});
