// harness-test-tier: fast
import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveHarnessLayout, sha256Text } from "@harness-anything/kernel";
import { applyCanonicalTree } from "../src/canonical-tree-materialization.ts";
import { writeFileDurablyFrom, writeSymbolicLinkDurably } from "../src/durable-file.ts";
import { localGitWorktreeSettlement } from "../src/store/local-version-control-system.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const SYMBOLIC_LINK_MEDIA_TYPE = "application/vnd.harness.symbolic-link";

function withSimulatedPlatformAndSymlinkError<T>(
  platform: NodeJS.Platform,
  errnoCode: string,
  fn: (stats: { readonly symlinkCalls: () => number }) => T,
): T {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const originalSymlinkSync = fs.symlinkSync;
  let calls = 0;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  fs.symlinkSync = function failingSymlinkSync() {
    calls += 1;
    const error = Object.assign(new Error(`${errnoCode}: operation not permitted, symlink`), { code: errnoCode });
    throw error;
  } as typeof fs.symlinkSync;
  syncBuiltinESMExports();
  try {
    return fn({ symlinkCalls: () => calls });
  } finally {
    fs.symlinkSync = originalSymlinkSync;
    syncBuiltinESMExports();
    if (originalPlatformDescriptor) Object.defineProperty(process, "platform", originalPlatformDescriptor);
  }
}

test("writeSymbolicLinkDurably and writeFileDurablyFrom fall back to regular pointer file on Windows EPERM with zero .tmp residue", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-win-symlink-durable-"));
  t.after(() => removeTempRepository(root));
  const target = path.join(root, "alter-ego-app");
  const linkTarget = "/Users/example/Projects/alter-ego-app";

  withSimulatedPlatformAndSymlinkError("win32", "EPERM", ({ symlinkCalls }) => {
    const result = writeSymbolicLinkDurably(target, linkTarget);
    assert.equal(result, "pointer-file");
    assert.equal(symlinkCalls(), 1);
  });

  assert.equal(lstatSync(target).isFile(), true);
  assert.equal(lstatSync(target).isSymbolicLink(), false);
  assert.equal(readFileSync(target, "utf8"), linkTarget);
  assert.deepEqual(readdirSync(root), ["alter-ego-app"]);

  // Direct writeFileDurablyFrom call with { symbolicLink } behaves identically.
  const target2 = path.join(root, "human-kernel");
  withSimulatedPlatformAndSymlinkError("win32", "EPERM", () => {
    writeFileDurablyFrom(target2, { symbolicLink: "/Users/example/Projects/alter-ego-app/human-kernel" });
  });
  assert.equal(readFileSync(target2, "utf8"), "/Users/example/Projects/alter-ego-app/human-kernel");
  assert.deepEqual(readdirSync(root).sort(), ["alter-ego-app", "human-kernel"]);
});

test("writeSymbolicLinkDurably never masks non-EPERM errors on Windows or EPERM on POSIX", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-win-symlink-errors-"));
  t.after(() => removeTempRepository(root));

  withSimulatedPlatformAndSymlinkError("win32", "ENOSPC", () => {
    assert.throws(
      () => writeSymbolicLinkDurably(path.join(root, "disk-full"), "/tmp/target"),
      (error: NodeJS.ErrnoException) => error.code === "ENOSPC",
    );
  });
  assert.deepEqual(readdirSync(root), []);

  withSimulatedPlatformAndSymlinkError("darwin", "EPERM", () => {
    assert.throws(
      () => writeSymbolicLinkDurably(path.join(root, "posix-eperm"), "/tmp/target"),
      (error: NodeJS.ErrnoException) => error.code === "EPERM",
    );
  });
  assert.deepEqual(readdirSync(root), []);
});

test("applyCanonicalTree degrades Windows EPERM symlinks to pointer files without rewrite loops and preserves dirty/delete detection", (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-win-symlink-tree-"));
  t.after(() => removeTempRepository(rootDir));
  const layout = resolveHarnessLayout({ rootDir, layoutOverrides: { authoredRoot: "authored" } });
  const markerPath = path.join(rootDir, "fleet-materialized.json");
  const logical = "context/development/external-source-packs/personal-agent-context/raw-local/alter-ego-app";
  const linkTarget = "/Users/example/Projects/alter-ego-app";
  const entries = new Map([[logical, { sha256: sha256Text(linkTarget), mediaType: SYMBOLIC_LINK_MEDIA_TYPE }]]);

  withSimulatedPlatformAndSymlinkError("win32", "EPERM", ({ symlinkCalls }) => {
    // Round 1: initial materialization degrades cleanly to pointer file.
    const round1 = applyCanonicalTree({
      layout,
      markerPath,
      generation: 1,
      revision: 10,
      entries,
      readContent: (p) => (p === logical ? Buffer.from(linkTarget, "utf8") : null),
    });
    assert.deepEqual(round1.dirtyPaths, []);
    assert.equal(round1.settlements.length, 1);
    assert.deepEqual(round1.degradedSymbolicLinks, [{ path: logical, target: linkTarget, code: "EPERM" }]);
    assert.equal(symlinkCalls(), 1);

    const materializedFile = path.join(layout.authoredRoot, ...logical.split("/"));
    assert.equal(lstatSync(materializedFile).isFile(), true);
    assert.equal(readFileSync(materializedFile, "utf8"), linkTarget);
    assert.deepEqual(readdirSync(path.dirname(materializedFile)), ["alter-ego-app"]);

    // Round 2: full re-materialization recognizes degraded pointer file -> zero rewrite loop!
    const round2 = applyCanonicalTree({
      layout,
      markerPath,
      generation: 1,
      revision: 11,
      entries,
      readContent: (p) => (p === logical ? Buffer.from(linkTarget, "utf8") : null),
    });
    assert.deepEqual(round2.dirtyPaths, []);
    assert.deepEqual(round2.settlements, []);
    assert.equal(round2.degradedSymbolicLinks, undefined);
    assert.equal(symlinkCalls(), 1, "subsequent sync must not re-attempt symlinkSync in a rewrite loop");

    // Round 3: local edit to the pointer file is still detected as dirty.
    writeFileSync(materializedFile, "/edited/locally", "utf8");
    const round3 = applyCanonicalTree({
      layout,
      markerPath,
      generation: 1,
      revision: 12,
      entries,
      readContent: (p) => (p === logical ? Buffer.from(linkTarget, "utf8") : null),
    });
    assert.deepEqual(round3.dirtyPaths, [logical]);
    assert.equal(readFileSync(materializedFile, "utf8"), "/edited/locally");

    // Restore original bytes, then canonical deletion removes the pointer file cleanly.
    writeFileSync(materializedFile, linkTarget, "utf8");
    const round4 = applyCanonicalTree({
      layout,
      markerPath,
      generation: 1,
      revision: 13,
      entries: new Map(),
      readContent: () => null,
    });
    assert.deepEqual(round4.dirtyPaths, []);
    assert.deepEqual(round4.settlements, [{ path: logical, action: "delete", copy: null }]);
    assert.equal(existsSync(materializedFile), false);
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { readonly symbolicLinkPointers?: unknown };
    assert.equal(marker.symbolicLinkPointers, undefined);
  });
});

test("localGitWorktreeSettlement.visible falls back on Windows EPERM and cleans up staged markers on real errors", (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-win-symlink-visible-"));
  t.after(() => removeTempRepository(rootDir));
  const repoRoot = path.join(rootDir, "ledger");
  mkdirSync(repoRoot, { recursive: true });

  withSimulatedPlatformAndSymlinkError("win32", "EPERM", () => {
    localGitWorktreeSettlement.visible(repoRoot, [
      { target: "docs/readme.md", body: "# hi\n", mode: "100644" },
      { target: "docs/alter-ego-app", body: "/Users/example/Projects/alter-ego-app", mode: "120000" },
    ]);
  });

  assert.equal(readFileSync(path.join(repoRoot, "docs", "readme.md"), "utf8"), "# hi\n");
  assert.equal(
    readFileSync(path.join(repoRoot, "docs", "alter-ego-app"), "utf8"),
    "/Users/example/Projects/alter-ego-app",
  );
  assert.deepEqual(readdirSync(path.join(repoRoot, "docs")).sort(), ["alter-ego-app", "readme.md"]);

  // Non-EPERM failure still throws and removes already-staged .ha-visible-* markers from earlier items.
  withSimulatedPlatformAndSymlinkError("win32", "EACCES", () => {
    assert.throws(
      () =>
        localGitWorktreeSettlement.visible(repoRoot, [
          { target: "fail-batch/first.md", body: "first\n", mode: "100644" },
          { target: "fail-batch/link", body: "/target", mode: "120000" },
        ]),
      (error: NodeJS.ErrnoException) => error.code === "EACCES",
    );
  });
  assert.deepEqual(readdirSync(path.join(repoRoot, "fail-batch")), []);
});
