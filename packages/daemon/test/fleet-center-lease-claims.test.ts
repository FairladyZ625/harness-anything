// harness-test-tier: fast
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  discardOwnedClaims,
  reclaimConsumedClaims,
  type FleetLeaseClaimsContext,
} from "../src/daemon-host/fleet/center-lease-claims.ts";
import { createNodeSessionStatus } from "../src/daemon-host/fleet/node-session-status.ts";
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

  let parentFilePath = "";
  const parentFileHarness = createClaimsHarness(
    t,
    {
      "staged-parent-file": stagedUpload("node-1", "repo-target", "staged-parent-file"),
    },
    {
      createClaimsDir: false,
      safeLocalOverride: () => path.join(parentFilePath, "doc-sync-claims"),
    },
  );
  parentFilePath = path.join(parentFileHarness.root, "parent-is-file");
  writeFileSync(parentFilePath, "not-a-directory");

  assert.throws(() => reclaimConsumedClaims(parentFileHarness.context, "repo-target"), { code: "ENOTDIR" });
  assert.equal(parentFileHarness.safeLocalCalls.length, 1);
  assert.equal(parentFileHarness.persistCalls(), 0);
  assert.ok(Object.hasOwn(parentFileHarness.state.uploads, "staged-parent-file"));
  assert.equal(parentFileHarness.claimGenerations["staged-parent-file"], 1);
});

test("reclaimConsumedClaims handles traverse-only (0o300) claimsDir and refuses metadata deletion on untraversable (0o000) paths", (t) => {
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) {
    t.skip("requires non-root POSIX permissions");
    return;
  }

  const traverseOnly = createClaimsHarness(t, {
    "staged-present": stagedUpload("node-1", "repo-target", "staged-present"),
    "staged-consumed": stagedUpload("node-1", "repo-target", "staged-consumed"),
    "pending-1": pendingUpload("node-1", "repo-target", "pending-1"),
    "other-1": stagedUpload("node-1", "repo-other", "other-1"),
  });
  writeFileSync(path.join(traverseOnly.claimsDir, "staged-present"), "staged");
  chmodSync(traverseOnly.claimsDir, 0o300);
  try {
    reclaimConsumedClaims(traverseOnly.context, "repo-target");
  } finally {
    chmodSync(traverseOnly.claimsDir, 0o700);
  }
  assert.equal(traverseOnly.safeLocalCalls.length, 1);
  assert.equal(traverseOnly.persistCalls(), 1);
  assert.deepEqual(Object.keys(traverseOnly.state.uploads).sort(), ["other-1", "pending-1", "staged-present"]);
  assert.equal(traverseOnly.claimGenerations["staged-present"], 1);
  assert.equal(Object.hasOwn(traverseOnly.claimGenerations, "staged-consumed"), false);

  const lockedDir = createClaimsHarness(t, {
    "staged-locked-a": stagedUpload("node-1", "repo-target", "staged-locked-a"),
    "staged-locked-b": stagedUpload("node-1", "repo-target", "staged-locked-b"),
  });
  writeFileSync(path.join(lockedDir.claimsDir, "staged-locked-a"), "staged");
  chmodSync(lockedDir.claimsDir, 0o000);
  try {
    assert.throws(() => reclaimConsumedClaims(lockedDir.context, "repo-target"), /EACCES|EPERM/u);
  } finally {
    chmodSync(lockedDir.claimsDir, 0o700);
  }
  assert.equal(lockedDir.safeLocalCalls.length, 1);
  assert.equal(lockedDir.persistCalls(), 0);
  assert.deepEqual(Object.keys(lockedDir.state.uploads).sort(), ["staged-locked-a", "staged-locked-b"]);
  assert.equal(lockedDir.claimGenerations["staged-locked-a"], 1);
  assert.equal(lockedDir.claimGenerations["staged-locked-b"], 1);

  let lockedParent = "";
  const lockedParentHarness = createClaimsHarness(
    t,
    {
      "staged-under-locked-parent": stagedUpload("node-1", "repo-target", "staged-under-locked-parent"),
    },
    {
      createClaimsDir: false,
      safeLocalOverride: () => path.join(lockedParent, "doc-sync-claims"),
    },
  );
  lockedParent = path.join(lockedParentHarness.root, "locked-parent");
  const nestedClaims = path.join(lockedParent, "doc-sync-claims");
  mkdirSync(nestedClaims, { recursive: true });
  writeFileSync(path.join(nestedClaims, "staged-under-locked-parent"), "staged");
  chmodSync(lockedParent, 0o000);
  try {
    assert.throws(() => reclaimConsumedClaims(lockedParentHarness.context, "repo-target"), /EACCES|EPERM/u);
  } finally {
    chmodSync(lockedParent, 0o700);
  }
  assert.equal(lockedParentHarness.safeLocalCalls.length, 1);
  assert.equal(lockedParentHarness.persistCalls(), 0);
  assert.ok(Object.hasOwn(lockedParentHarness.state.uploads, "staged-under-locked-parent"));
  assert.equal(lockedParentHarness.claimGenerations["staged-under-locked-parent"], 1);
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

test("discardOwnedClaims resolves claims and parts directories once per batch and enforces ownership and generation fences", (t) => {
  const uploads: Record<string, Upload> = {};
  const changes: { candidate: { ref: string } }[] = [];
  const expectedGenerations = new Map<string, number>();
  for (let index = 0; index < 20; index += 1) {
    const id = `batch-${index}`;
    uploads[id] = stagedUpload("node-1", "repo-target", id);
    changes.push({ candidate: { ref: `doc-sync-claims/${id}` } });
    expectedGenerations.set(id, 1);
  }
  uploads["other-node"] = stagedUpload("node-2", "repo-target", "other-node");
  uploads["other-repo"] = stagedUpload("node-1", "repo-other", "other-repo");
  uploads["stale-gen"] = stagedUpload("node-1", "repo-target", "stale-gen");
  uploads["unlisted-gen"] = stagedUpload("node-1", "repo-target", "unlisted-gen");
  changes.push({ candidate: { ref: "doc-sync-claims/stale-gen" } });
  changes.push({ candidate: { ref: "doc-sync-claims/unlisted-gen" } });
  expectedGenerations.set("stale-gen", 99);
  const harness = createClaimsHarness(t, uploads);
  for (let index = 0; index < 20; index += 1) {
    writeFileSync(path.join(harness.claimsDir, `batch-${index}`), "claim");
    writeFileSync(path.join(harness.partsDir, `batch-${index}.part`), "part");
  }
  writeFileSync(path.join(harness.claimsDir, "stale-gen"), "claim");
  writeFileSync(path.join(harness.partsDir, "stale-gen.part"), "part");
  writeFileSync(path.join(harness.claimsDir, "unlisted-gen"), "claim");
  writeFileSync(path.join(harness.partsDir, "unlisted-gen.part"), "part");

  discardOwnedClaims(harness.context, "node-1", "repo-target", changes, expectedGenerations);

  assert.deepEqual(harness.safeLocalCalls, [
    { repoId: "repo-target", child: "doc-sync-claims" },
    { repoId: "repo-target", child: "fleet-uploads" },
  ]);
  assert.equal(harness.persistCalls(), 1);
  assert.deepEqual(Object.keys(harness.state.uploads).sort(), [
    "other-node",
    "other-repo",
    "stale-gen",
    "unlisted-gen",
  ]);
  for (let index = 0; index < 20; index += 1) {
    assert.equal(existsSync(path.join(harness.claimsDir, `batch-${index}`)), false);
    assert.equal(existsSync(path.join(harness.partsDir, `batch-${index}.part`)), false);
  }
  assert.equal(existsSync(path.join(harness.claimsDir, "stale-gen")), true);
  assert.equal(existsSync(path.join(harness.partsDir, "stale-gen.part")), true);
  assert.equal(harness.claimGenerations["stale-gen"], 1);
  assert.equal(existsSync(path.join(harness.claimsDir, "unlisted-gen")), true);
  assert.equal(existsSync(path.join(harness.partsDir, "unlisted-gen.part")), true);
  assert.equal(harness.claimGenerations["unlisted-gen"], 1);
});

test("discardOwnedClaims pins failed fleet-uploads resolution to one attempt per batch while still cleaning claims and metadata", (t) => {
  const uploads: Record<string, Upload> = {};
  const changes: { candidate: { ref: string } }[] = [];
  for (let index = 0; index < 5; index += 1) {
    const id = `err-${index}`;
    uploads[id] = stagedUpload("node-1", "repo-target", id);
    changes.push({ candidate: { ref: `doc-sync-claims/${id}` } });
  }
  let claimsDir = "";
  const harness = createClaimsHarness(t, uploads, {
    safeLocalOverride: (_repoId, child) => {
      if (child === "fleet-uploads") {
        throw new FleetFault("unsafe_staging", "Fleet staging cannot traverse a symbolic link.");
      }
      return claimsDir;
    },
  });
  claimsDir = harness.claimsDir;
  for (let index = 0; index < 5; index += 1) {
    writeFileSync(path.join(harness.claimsDir, `err-${index}`), "claim");
  }

  discardOwnedClaims(harness.context, "node-1", "repo-target", changes);

  assert.deepEqual(harness.safeLocalCalls, [
    { repoId: "repo-target", child: "doc-sync-claims" },
    { repoId: "repo-target", child: "fleet-uploads" },
  ]);
  assert.equal(harness.persistCalls(), 1);
  assert.deepEqual(Object.keys(harness.state.uploads), []);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(existsSync(path.join(harness.claimsDir, `err-${index}`)), false);
  }
});

test("reclaimConsumedClaims expires abandoned staged uploads past stagedUploadTtlMs (including legacy mtime-only entries) while preserving fresh, receiving, and untracked files", (t) => {
  const ttlMs = daemonProtocolFleetPolicy.defaultValue.fleet.stagedUploadTtlMs;
  assert.equal(typeof ttlMs, "number", "daemonProtocolFleetPolicy must declare fleet.stagedUploadTtlMs");
  const nowMs = Date.parse("2026-12-16T20:00:00.000Z");
  const uploads: Record<string, Upload> = {
    "expired-stamped": {
      ...stagedUpload("node-1", "repo-target", "expired-stamped"),
      stagedAt: new Date(nowMs - ttlMs - 1_000).toISOString(),
    },
    "fresh-stamped": {
      ...stagedUpload("node-1", "repo-target", "fresh-stamped"),
      stagedAt: new Date(nowMs - ttlMs + 60_000).toISOString(),
    },
    "expired-legacy": stagedUpload("node-2", "repo-target", "expired-legacy"),
    "fresh-legacy": stagedUpload("node-2", "repo-target", "fresh-legacy"),
    "receiving-old": pendingUpload("node-1", "repo-target", "receiving-old"),
    "other-repo-expired": {
      ...stagedUpload("node-1", "repo-other", "other-repo-expired"),
      stagedAt: new Date(nowMs - ttlMs - 60_000).toISOString(),
    },
  };
  const harness = createClaimsHarness(t, uploads);
  (harness.context as { now?: () => string }).now = () => new Date(nowMs).toISOString();

  for (const id of ["expired-stamped", "fresh-stamped", "expired-legacy", "fresh-legacy"]) {
    writeFileSync(path.join(harness.claimsDir, id), "claim-bytes");
    writeFileSync(path.join(harness.partsDir, `${id}.part`), "part-bytes");
  }
  // Legacy entries rely on file mtime when stagedAt is absent.
  const oldDate = new Date(nowMs - ttlMs - 120_000);
  const freshDate = new Date(nowMs - 30_000);
  utimesSync(path.join(harness.claimsDir, "expired-legacy"), oldDate, oldDate);
  utimesSync(path.join(harness.claimsDir, "fresh-legacy"), freshDate, freshDate);
  // Untracked local doc-sync claim file must never be touched by Fleet reclaim.
  writeFileSync(path.join(harness.claimsDir, "untracked-local-claim"), "local-only");
  utimesSync(path.join(harness.claimsDir, "untracked-local-claim"), oldDate, oldDate);

  reclaimConsumedClaims(harness.context, "repo-target");

  assert.equal(harness.persistCalls(), 1, "expired sweep must persist once");
  assert.deepEqual(Object.keys(harness.state.uploads).sort(), [
    "fresh-legacy",
    "fresh-stamped",
    "other-repo-expired",
    "receiving-old",
  ]);
  assert.equal(existsSync(path.join(harness.claimsDir, "expired-stamped")), false);
  assert.equal(existsSync(path.join(harness.partsDir, "expired-stamped.part")), false);
  assert.equal(existsSync(path.join(harness.claimsDir, "expired-legacy")), false);
  assert.equal(existsSync(path.join(harness.partsDir, "expired-legacy.part")), false);
  assert.equal(Object.hasOwn(harness.claimGenerations, "expired-stamped"), false);
  assert.equal(Object.hasOwn(harness.claimGenerations, "expired-legacy"), false);
  // Negative controls: fresh staged, active receiving, and untracked files stay untouched.
  assert.equal(existsSync(path.join(harness.claimsDir, "fresh-stamped")), true);
  assert.equal(existsSync(path.join(harness.claimsDir, "fresh-legacy")), true);
  assert.equal(existsSync(path.join(harness.claimsDir, "untracked-local-claim")), true);
  assert.equal(harness.claimGenerations["fresh-stamped"], 1);
  assert.equal(harness.claimGenerations["fresh-legacy"], 1);
});

test("createNodeSessionStatus cleans orphaned node-sessions durable temp files on startup without touching live files", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-node-session-tmp-"));
  t.after(() => removeTempRepository(root));
  const liveFile = path.join(root, "node-sessions.json");
  const orphanWithPid = path.join(root, "node-sessions.json.12345.11111111-2222-3333-4444-555555555555.tmp");
  const orphanLegacy = path.join(root, "node-sessions.json.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp");
  const unrelatedTmp = path.join(root, "other.json.12345.11111111-2222-3333-4444-555555555555.tmp");
  writeFileSync(liveFile, "[]\n");
  writeFileSync(orphanWithPid, "partial");
  writeFileSync(orphanLegacy, "partial");
  writeFileSync(unrelatedTmp, "keep");

  const status = createNodeSessionStatus({ file: liveFile, now: () => "2026-12-16T20:00:00.000Z" });
  status.close();

  assert.equal(existsSync(liveFile), true);
  assert.equal(existsSync(orphanWithPid), false, "pid-tagged node-sessions orphan tmp must be cleaned");
  assert.equal(existsSync(orphanLegacy), false, "legacy uuid node-sessions orphan tmp must be cleaned");
  assert.equal(existsSync(unrelatedTmp), true, "unrelated tmp file must not be removed");
});
