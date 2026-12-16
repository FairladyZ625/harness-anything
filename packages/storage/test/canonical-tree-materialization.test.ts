// harness-test-tier: contract
import assert from "node:assert/strict";
import fs, {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { sha256Bytes } from "@harness-anything/kernel";
import { applyCanonicalTree, revokeCanonicalTree } from "../src/canonical-tree-materialization.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const symbolicLink = "application/vnd.harness.symbolic-link";
const symlinkSkip = process.platform === "win32" && "requires POSIX file-symbolic-link semantics";

function tree(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-canonical-tree-"));
  t.after(() => removeTempRepository(root));
  const authoredRoot = path.join(root, "authored"),
    markerPath = path.join(root, "marker.json");
  mkdirSync(authoredRoot);
  return {
    root,
    markerPath,
    file: (logical: string) => path.join(authoredRoot, logical),
    apply(
      documents: readonly (readonly [path: string, body: string, mediaType?: string])[],
      options: Partial<Pick<Parameters<typeof applyCanonicalTree>[0], "selectedPaths" | "preview">> = {},
    ) {
      const bodies = new Map(documents.map(([logical, body]) => [logical, Buffer.from(body)]));
      return applyCanonicalTree({
        layout: { authoredRoot, decisionsRoot: path.join(authoredRoot, "decisions") },
        markerPath,
        generation: 1,
        revision: 1,
        entries: new Map(
          documents.map(([logical, , mediaType = "text/plain"]) => [
            logical,
            { sha256: sha256Bytes(bodies.get(logical)!), mediaType },
          ]),
        ),
        readContent: (logical) => bodies.get(logical) ?? null,
        ...options,
      });
    },
    revoke: () => revokeCanonicalTree(authoredRoot, markerPath),
  };
}

test(
  "canonical materialization hashes directory and dangling links, restores links, and updates owned links",
  { skip: symlinkSkip },
  (t) => {
    const { root, file, apply } = tree(t);
    const external = path.join(root, "external");
    mkdirSync(external);
    writeFileSync(path.join(external, "keep"), "outside");
    symlinkSync(external, file("directory-link"));
    symlinkSync("missing", file("dangling"));
    const documents = [
      ["directory-link", external, symbolicLink],
      ["dangling", "missing", symbolicLink],
      ["new-link", "also-missing", symbolicLink],
    ] as const;
    const initial = apply(documents);
    assert.deepEqual(initial.dirtyPaths, []);
    assert.deepEqual(
      initial.settlements.map(({ path }) => path),
      ["new-link"],
    );
    assert.equal(readlinkSync(file("directory-link")), external);
    assert.equal(readlinkSync(file("dangling")), "missing");
    assert.equal(readlinkSync(file("new-link")), "also-missing");

    const updated = apply([["directory-link", "other", symbolicLink], ...documents.slice(1)]);
    assert.deepEqual(updated.dirtyPaths, []);
    assert.equal(readlinkSync(file("directory-link")), "other");
    assert.equal(readFileSync(path.join(external, "keep"), "utf8"), "outside");
    unlinkSync(file("directory-link"));
    symlinkSync("local-edit", file("directory-link"));
    const conflict = apply(documents, { selectedPaths: ["directory-link"] });
    assert.deepEqual(conflict.dirtyPaths, ["directory-link"]);
    assert.equal(readlinkSync(file("directory-link")), "local-edit");
  },
);

test(
  "canonical materialization replaces owned files containing legacy link bytes even when the digest is unchanged",
  { skip: symlinkSkip },
  (t) => {
    const { file, apply } = tree(t);
    apply([["link", "missing"]]);
    const restored = apply([["link", "missing", symbolicLink]], { selectedPaths: ["link"] });
    assert.deepEqual(restored.dirtyPaths, []);
    assert.equal(readlinkSync(file("link")), "missing");
  },
);

test(
  "canonical deletion and revocation remove dangling links without traversing their targets",
  { skip: symlinkSkip },
  (t) => {
    const { root, file, apply, revoke } = tree(t);
    const external = path.join(root, "external");
    mkdirSync(external);
    writeFileSync(path.join(external, "keep"), "outside");
    symlinkSync(external, file("directory-link"));
    symlinkSync("missing", file("dangling"));
    const revokeEntry = ["revoked", "missing", symbolicLink] as const;
    apply([["directory-link", external, symbolicLink], ["dangling", "missing", symbolicLink], revokeEntry]);
    assert.deepEqual(apply([revokeEntry]).settlements, [
      { path: "directory-link", action: "delete", copy: null },
      { path: "dangling", action: "delete", copy: null },
    ]);
    assert.equal(lstatSync(file("directory-link"), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(file("dangling"), { throwIfNoEntry: false }), undefined);
    revoke();
    assert.equal(lstatSync(file("revoked"), { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(path.join(external, "keep"), "utf8"), "outside");
  },
);

test("a linked parent cannot redirect canonical tree writes or revocation", { skip: symlinkSkip }, (t) => {
  const { root, file, apply, revoke } = tree(t);
  const external = path.join(root, "external");
  apply([["parent/child", "original"]]);
  renameSync(file("parent"), external);
  symlinkSync(external, file("parent"));

  assert.deepEqual(apply([["parent/child", "changed"]]).dirtyPaths, ["parent/child"]);
  assert.deepEqual(apply([]).dirtyPaths, ["parent/child"]);
  revoke();
  assert.equal(readFileSync(path.join(external, "child"), "utf8"), "original");
});

test("a directory at a document path survives upsert, canonical deletion, and revocation", (t) => {
  const { file, apply, revoke } = tree(t);
  mkdirSync(file("collision"));
  writeFileSync(file("collision/keep"), "local");
  assert.deepEqual(apply([["collision", "document"]]).dirtyPaths, ["collision"]);

  apply([["owned", "document"]]);
  // Replace a previously materialized document with a local directory.
  const owned = file("owned");
  renameSync(owned, file("saved"));
  mkdirSync(owned);
  writeFileSync(file("owned/keep"), "local");
  assert.deepEqual(apply([]).dirtyPaths, ["owned"]);
  revoke();
  assert.equal(readFileSync(file("collision/keep"), "utf8"), "local");
  assert.equal(readFileSync(file("owned/keep"), "utf8"), "local");
});

test("resumed pruning retires task directories whose owned files are already missing", (t) => {
  const { file, apply } = tree(t);
  const ownedPath = "tasks/task_finished/artifacts/reports/closeout.md",
    secondOwnedPath = "tasks/task_local/artifacts/reports/owned.md",
    localPath = "tasks/task_local/artifacts/reports/notes.md";
  apply([
    [ownedPath, "owned"],
    [secondOwnedPath, "also owned"],
  ]);
  writeFileSync(file(localPath), "unmanaged local file");
  unlinkSync(file(ownedPath));
  unlinkSync(file(secondOwnedPath));

  const result = apply([]);

  assert.deepEqual(result.dirtyPaths, []);
  assert.equal(lstatSync(file("tasks/task_finished"), { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(file("tasks/task_local"), { throwIfNoEntry: false })?.isDirectory(), true);
  assert.equal(readFileSync(file(localPath), "utf8"), "unmanaged local file");
});

test(
  "bulk pruning syncs each touched parent directory once before the marker",
  { skip: process.platform === "win32" },
  (t) => {
    const { file, markerPath, apply } = tree(t);
    const documents = [
      ["tasks/task_a/artifacts/one.md", "one"],
      ["tasks/task_a/artifacts/two.md", "two"],
      ["tasks/task_b/artifacts/three.md", "three"],
    ] as const;
    apply(documents);
    const touchedParents = new Set(documents.map(([logical]) => path.dirname(file(logical)))),
      previousMarker = readFileSync(markerPath, "utf8"),
      syncCounts = new Map<string, number>(),
      openSync = fs.openSync;
    fs.openSync = function (fileOrFd, flags, ...args) {
      if (typeof fileOrFd === "string" && flags === "r" && touchedParents.has(fileOrFd)) {
        assert.equal(readFileSync(markerPath, "utf8"), previousMarker);
        syncCounts.set(fileOrFd, (syncCounts.get(fileOrFd) ?? 0) + 1);
      }
      return Reflect.apply(openSync, this, [fileOrFd, flags, ...args]);
    } as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      apply([]);
    } finally {
      fs.openSync = openSync;
      syncBuiltinESMExports();
    }

    assert.deepEqual(
      [...syncCounts].sort(([left], [right]) => left.localeCompare(right)),
      [...touchedParents].sort().map((directory) => [directory, 1]),
    );
  },
);

test(
  "per-pass parent directory cache refuses sibling symlink redirects and invalidates when a link is materialized earlier in the pass",
  { skip: symlinkSkip },
  (t) => {
    const { root, file, apply } = tree(t);
    const external = path.join(root, "external");
    mkdirSync(external);
    writeFileSync(path.join(external, "keep"), "outside");
    symlinkSync(external, file("linked"));

    const siblingRedirect = apply([
      ["linked/a.md", "first"],
      ["linked/b.md", "second"],
      ["fresh/dir/c.md", "third"],
      ["fresh/dir/d.md", "fourth"],
    ]);
    assert.deepEqual(siblingRedirect.dirtyPaths, ["linked/a.md", "linked/b.md"]);
    assert.equal(readFileSync(file("fresh/dir/c.md"), "utf8"), "third");
    assert.equal(readFileSync(file("fresh/dir/d.md"), "utf8"), "fourth");

    // Writing a symbolic link at `same-pass-link` must invalidate the parent cache before
    // `same-pass-link/child.md` is evaluated later in the same pass.
    const samePassLink = apply([
      ["same-pass-link", external, symbolicLink],
      ["same-pass-link/child.md", "must-not-redirect"],
    ]);
    assert.deepEqual(samePassLink.dirtyPaths, ["same-pass-link/child.md"]);
    assert.equal(lstatSync(path.join(external, "child.md"), { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(path.join(external, "keep"), "utf8"), "outside");
  },
);

test(
  "symlinked or directory-colliding route-owned read-only projections remain in dirtyPaths and are never overwritten",
  { skip: symlinkSkip },
  (t) => {
    const { root, file, apply } = tree(t);
    const indexPath = "tasks/task_sym/INDEX.md";
    const execPath = "tasks/task_sym/executions/exe_1.md";
    const outside = path.join(root, "outside-target.md");
    writeFileSync(outside, "external target\n");

    apply([
      [indexPath, "# Canonical Index\n"],
      [execPath, "# Canonical Exec\n"],
    ]);

    unlinkSync(file(indexPath));
    symlinkSync(outside, file(indexPath));
    unlinkSync(file(execPath));
    mkdirSync(file(execPath));
    writeFileSync(path.join(file(execPath), "keep.md"), "local dir entry\n");

    const upsertConflict = apply(
      [
        [indexPath, "# Updated Canonical Index\n"],
        [execPath, "# Updated Canonical Exec\n"],
      ],
      { selectedPaths: [indexPath, execPath] },
    );
    assert.deepEqual(upsertConflict.dirtyPaths, [indexPath, execPath]);
    assert.equal(lstatSync(file(indexPath)).isSymbolicLink(), true);
    assert.equal(readlinkSync(file(indexPath)), outside);
    assert.equal(readFileSync(outside, "utf8"), "external target\n");
    assert.equal(lstatSync(file(execPath)).isDirectory(), true);
    assert.equal(readFileSync(path.join(file(execPath), "keep.md"), "utf8"), "local dir entry\n");

    const pruneConflict = apply([], { selectedPaths: [indexPath, execPath] });
    assert.deepEqual(pruneConflict.dirtyPaths, [indexPath, execPath]);
    assert.equal(lstatSync(file(indexPath)).isSymbolicLink(), true);
    assert.equal(lstatSync(file(execPath)).isDirectory(), true);
  },
);
