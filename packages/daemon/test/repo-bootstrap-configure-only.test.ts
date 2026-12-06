// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { bindWriterGenerationToken, resolveHarnessLayout } from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  bootstrapRepo,
  removeHarnessIgnoreRules,
  resolveRepoBootstrap,
  type RepoBootstrapReceipt,
  type RepoBootstrapRequest,
} from "../src/daemon-host/repo-bootstrap.ts";
import { openRepoCell } from "../src/daemon-host/repo-cell-open.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const repoId = "configure-only";
const auth = {
  transportKind: "unix-socket",
  unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0, source: "unix-socket-filesystem-owner-boundary" },
} as unknown as DaemonAuthenticationContext;
const writer = { workspaceId: repoId, ownerId: "configure-only-test", generation: 0 };
function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}
function init(
  rootDir: string,
  configureOnly: boolean,
  extra: Partial<RepoBootstrapRequest> = {},
): RepoBootstrapReceipt {
  const request: RepoBootstrapRequest = {
    rootDir,
    repoId,
    personId: "owner",
    displayName: "Owner",
    ...(configureOnly ? { configureOnly: true } : {}),
    ...extra,
  };
  return bootstrapRepo(resolveRepoBootstrap(request, auth), writer, bindWriterGenerationToken(writer));
}

test("init --configure-only reapplies ledger maintenance without writing the workspace", async () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-configure-only-")));
  try {
    git(rootDir, "init", "-q");
    assert.equal(init(rootDir, false).publication.ok, true);
    const ledgerRoot = path.join(rootDir, "harness"),
      head = git(ledgerRoot, "rev-parse", "HEAD");
    const unprojected = await openRepoCell({
      rootDir: canonicalRoot(rootDir),
      repoId: workspaceId(repoId),
      ownerId: "configure-only-test",
    });
    // The cell is fully attached here, so the honest answer is "this ledger never minted Settings",
    // not "the projection is still catching up" (which would suggest waiting could fix it).
    await assert.rejects(
      unprojected.read("repo.settings.read"),
      (error: Error & { code?: string }) =>
        error.code === "settings_entity_missing" && /ha settings update/u.test(error.message),
    );
    await unprojected.close();
    // Drop the pinned key so the reapply has something to do: an unconditional noop would pass the
    // no-write assertions below without ever proving that configuration is still applied.
    git(ledgerRoot, "config", "--unset", "maintenance.autoDetach");
    const reapplied = init(rootDir, true);
    assert.equal(reapplied.outcome, "applied");
    assert.match(reapplied.summary, /maintenance\.autoDetach=true/u);
    assert.equal(git(ledgerRoot, "config", "--get", "maintenance.autoDetach"), "true");
    assert.deepEqual(
      [reapplied.created, reapplied.updated, reapplied.drifted, reapplied.commit, reapplied.publication.changedPaths],
      [[], [], [], null, []],
    );
    assert.equal(git(ledgerRoot, "rev-parse", "HEAD"), head);
    assert.equal(init(rootDir, true).outcome, "noop");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("init --configure-only refuses a workspace that was never initialized", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-configure-only-absent-")));
  try {
    git(rootDir, "init", "-q");
    assert.throws(
      () => init(rootDir, true),
      (error: Error & { code?: string }) => error.code === "workspace_not_initialized",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("init --name on an initialized workspace rewrites only the top-level name and preserves every other document", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-init-rename-")));
  try {
    git(rootDir, "init", "-q");
    assert.equal(init(rootDir, false).publication.ok, true);
    const ledgerRoot = path.join(rootDir, "harness"),
      before = git(ledgerRoot, "rev-parse", "HEAD"),
      beforeBody = readFileSync(path.join(ledgerRoot, "harness.yaml"), "utf8");
    const renamed = init(rootDir, false, { name: "harness-anything" });
    assert.equal(renamed.outcome, "applied", JSON.stringify(renamed));
    assert.deepEqual(renamed.updated, ["harness/harness.yaml#name"]);
    assert.deepEqual([renamed.created, renamed.drifted], [[], []], "the rename must not create or orphan documents");
    assert.ok(renamed.preserved.length > 0, "the remaining scaffold documents must be listed as preserved");
    assert.equal(renamed.preserved.includes("harness/harness.yaml"), false);
    assert.deepEqual(renamed.publication.changedPaths, ["harness/harness.yaml"]);
    assert.ok(renamed.commit);
    const afterBody = readFileSync(path.join(ledgerRoot, "harness.yaml"), "utf8");
    assert.match(afterBody, /^name: "harness-anything"$/mu);
    assert.equal(
      afterBody,
      beforeBody.replace(/^name:[^\r\n]*$/mu, 'name: "harness-anything"'),
      "the rename entry rewrites exactly the top-level name line",
    );
    assert.deepEqual(
      git(ledgerRoot, "diff", "--name-only", `${before}..HEAD`).split("\n").filter(Boolean),
      ["harness.yaml"],
      "the rename commit touches the identity document alone",
    );
    const head = git(ledgerRoot, "rev-parse", "HEAD");
    const repeat = init(rootDir, false, { name: "harness-anything" });
    assert.equal(repeat.outcome, "noop", JSON.stringify(repeat));
    assert.deepEqual([repeat.created, repeat.updated, repeat.drifted], [[], [], []]);
    assert.equal(git(ledgerRoot, "rev-parse", "HEAD"), head, "an equal-name rerun writes nothing");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("bootstrap resolves zero-argument identity at the daemon boundary", () => {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-defaults-"))),
    rootDir = path.join(parent, "Fixture Repo");
  try {
    mkdirSync(rootDir);
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Fixture Owner");
    const resolved = resolveRepoBootstrap({ rootDir }, auth);
    assert.equal(resolved.repoId, "fixture-repo");
    assert.equal(resolved.actor.principal.personId, "person-fixture-owner");
    const people = resolved.machineDocuments.find(({ path: target }) => target === "harness/people.yaml");
    assert.equal(people, undefined, "bootstrap must not create a retired authorization roster");
    // The initial settings document carries the declared defaults and none of the retired walFlush group.
    const harness = resolved.machineDocuments.find(({ path: target }) => target === "harness/harness.yaml")?.body;
    assert.match(
      harness ?? "",
      /\n  defaultProfile: baseline\n  tasks:\n    wipLimit: \d+\n  agenda:\n    pinLimit: 30\n/u,
    );
    assert.doesNotMatch(harness ?? "", /walFlush|adaptive|milliseconds/u);
  } finally {
    removeTempRepository(parent);
  }
});

test("bootstrap reports an actionable identity error without git user.name", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-missing-name-")));
  try {
    git(rootDir, "init", "-q");
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL,
      previousSystem = process.env.GIT_CONFIG_SYSTEM;
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_SYSTEM = "/dev/null";
    try {
      assert.throws(
        () => resolveRepoBootstrap({ rootDir }, auth),
        (error: Error & { code?: string }) =>
          error.code === "bootstrap_identity_unavailable" && /git user\.name/u.test(error.message),
      );
    } finally {
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
      if (previousSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
      else process.env.GIT_CONFIG_SYSTEM = previousSystem;
    }
  } finally {
    removeTempRepository(rootDir);
  }
});

test("init does not append a rule an existing .gitignore glob already covers", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-ignore-glob-")));
  try {
    git(rootDir, "init", "-q");
    const ignorePath = path.join(rootDir, ".gitignore"),
      ignore = ".harness*/\n";
    writeFileSync(ignorePath, ignore);
    assert.equal(init(rootDir, false).publication.ok, true);
    assert.deepEqual(
      readFileSync(ignorePath, "utf8").split("\n"),
      [".harness*/", "/harness/", "/.worktrees/", ""],
      "git already ignores .harness through the glob; only the uncovered roots are appended",
    );
    assert.equal(git(rootDir, "check-ignore", "--no-index", ".harness/__probe__"), ".harness/__probe__");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("init leaves .gitignore byte-identical when existing rules already ignore every Harness root", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-ignore-covered-")));
  try {
    git(rootDir, "init", "-q");
    const ignorePath = path.join(rootDir, ".gitignore"),
      ignore = ".harness*/\n/harness/\n/.worktrees/\n";
    writeFileSync(ignorePath, ignore);
    assert.equal(init(rootDir, false).publication.ok, true);
    assert.equal(readFileSync(ignorePath, "utf8"), ignore);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("init still writes the durable rule when only this clone's .git/info/exclude covers the root", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-ignore-local-")));
  try {
    git(rootDir, "init", "-q");
    writeFileSync(path.join(rootDir, ".git", "info", "exclude"), ".harness*/\n/harness/\n/.worktrees/\n");
    assert.equal(init(rootDir, false).publication.ok, true);
    assert.deepEqual(
      readFileSync(path.join(rootDir, ".gitignore"), "utf8").split("\n"),
      ["/harness/", "/.harness/", "/.worktrees/", ""],
      "a clone-local exclude does not travel to clones or CI, so .gitignore must still carry the rules",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("init ignores the task worktrees directory and undoing it removes only the rules it added", () => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-ignore-")));
  try {
    git(rootDir, "init", "-q");
    writeFileSync(path.join(rootDir, ".gitignore"), "user-rule\n");
    assert.equal(init(rootDir, false).publication.ok, true);
    const ignorePath = path.join(rootDir, ".gitignore");
    assert.deepEqual(readFileSync(ignorePath, "utf8").split("\n"), [
      "user-rule",
      "/harness/",
      "/.harness/",
      "/.worktrees/",
      "",
    ]);
    const layout = resolveHarnessLayout(rootDir);
    removeHarnessIgnoreRules(rootDir, layout.authoredRoot, layout.localRoot);
    assert.equal(readFileSync(ignorePath, "utf8"), "user-rule\n");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("fleet bootstrap and configure-only verify the materialized tree without a ledger Git directory", (t) => {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-fleet-")));
  t.after(() => removeTempRepository(rootDir));
  for (const configureOnly of [false, true]) {
    const input = resolveRepoBootstrap(
      { rootDir, repoId, personId: "owner", displayName: "Owner", configureOnly },
      auth,
    );
    const receipt = bootstrapRepo(input, writer, bindWriterGenerationToken(writer), null);
    assert.equal(receipt.publication.ok, true);
    assert.equal(receipt.commit, null);
    assert.equal(receipt.authoredBranch, null);
    assert.equal(existsSync(path.join(rootDir, "harness", ".git")), false);
  }
});
