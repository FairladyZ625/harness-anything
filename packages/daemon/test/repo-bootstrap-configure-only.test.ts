// harness-test-tier: integration
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  bindWriterGenerationToken,
  readSettingsFacet,
  resolveHarnessLayout,
  validateReceiptAcceptance,
} from "@harness-anything/kernel";
import { WRITE_RECEIPT_SCHEMA } from "@harness-anything/kernel/internal/domain/receipt-domain-registry";
import { resolveRepoBootstrapDefaults } from "@harness-anything/preset";
import {
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
  openPersistentWriterEpoch,
} from "@harness-anything/storage";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedDecisionBody } from "../../../tools/fixtures/task-plan.mjs";
import { validateWriteReceipt } from "../../storage/test/store/canonical-generation.fixtures.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  acquireDaemonAutostartFlight,
  acquireDaemonSingleton,
  daemonAutostartLockPath,
  daemonSingletonLockPath,
} from "../src/daemon-host/daemon-singleton.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  bootstrapRepo,
  removeHarnessIgnoreRules,
  type RepoBootstrapReceipt,
  type RepoBootstrapRequest,
  resolveRepoBootstrap,
} from "../src/daemon-host/repo-bootstrap.ts";
import { acquireWorkspaceLock, staleWriterLock } from "../src/daemon-host/repo-cell-lock.ts";
import { openRepoCell } from "../src/daemon-host/repo-cell-open.ts";
import { settingsLastChanged } from "../src/daemon-host/repo-cell-settings-state.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  createRepositoryBaseRefCases,
  createRetiredSettingsMigrationCases,
  createSettingsEntityInitializationCases,
} from "./repo-bootstrap-configure-only.cases.ts";
import { openFencedRepoCell } from "./repo-settings.fixture.ts";

// --- Original host: repo-bootstrap-configure-only.test.ts ---
describe("repo-bootstrap-configure-only", () => {
  {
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
          [
            reapplied.created,
            reapplied.updated,
            reapplied.drifted,
            reapplied.commit,
            reapplied.publication.changedPaths,
          ],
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
        assert.deepEqual(
          [renamed.created, renamed.drifted],
          [[], []],
          "the rename must not create or orphan documents",
        );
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
  }

  // --- Consolidated from repo-bootstrap-owner-person.integration.test.ts ---
  {
    const openRepoCell = openFencedRepoCell;
    const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0, source: "unix-socket-filesystem-owner-boundary" },
    } as unknown as DaemonAuthenticationContext;

    test("the bootstrap owner is a Person a review awaits edge can target in a freshly initialized repository", async () => {
      const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-bootstrap-owner-person-"))),
        repoId = workspaceId("bootstrap-owner-person"),
        stateRoot = path.join(rootDir, "writer-epochs"),
        authority = openPersistentWriterEpoch({ stateRoot, holderId: "bootstrap-owner-person-test" }),
        lease = authority.acquire(repoId),
        owner = withPolicyGroup(
          {
            actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "owner-agent" } },
            source: "local" as const,
            authorizationBindingMode: "declared" as const,
          },
          "admin",
        ),
        reviewer = withPolicyGroup(
          { actor: { principal: { personId: "person-reviewer" }, executor: null }, source: "local" as const },
          "maintainer",
        );
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        cloneGoldenGitRepo(rootDir, { variant: "basic" });
        // The full `ha init` shape: no People action runs between bootstrap and the first review.
        cell = await openRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "bootstrap-owner-person-test",
          bootstrap: {
            ...resolveRepoBootstrap(
              { rootDir, repoId: "bootstrap-owner-person", personId: "person-owner", displayName: "Owner" },
              auth,
            ),
            actor: owner.actor,
            identityAuthorization: owner.identityAuthorization,
          },
          defaultWriterEpochFence: {
            schema: "harness-writer-epoch-fence/v1",
            stateRoot,
            repoId,
            epoch: lease.epoch,
            holderId: lease.holderId,
          },
        });
        const proposed = await cell.run(decisionProposal(), owner);
        assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
        const decisionId = receiptJson(proposed).decisionId as string,
          shown = receiptJson(await cell.run({ kind: "decision-show", decisionId }, owner)).decision as {
            readonly currentReviewContentDigest: `sha256:${string}`;
          },
          reportRef = `decisions/decision-${decisionId}/artifacts/reports/changes-requested.md`,
          reportPath = path.join(rootDir, "harness", ...reportRef.split("/"));
        mkdirSync(path.dirname(reportPath), { recursive: true });
        writeFileSync(reportPath, "# Review\n\nTwo corrections are needed.\n");
        const reviewed = await cell.run(
          {
            kind: "decision-review",
            decisionId,
            reviewId: "review-changes-requested",
            reviewContentDigest: shown.currentReviewContentDigest,
            verdict: "changes_requested",
            reason: "The proposal needs two corrections.",
            findings: [
              { findingId: "finding-1", text: "Name the first correction." },
              { findingId: "finding-2", text: "Name the second correction." },
            ],
            evidenceChecked: [],
            reportRef,
          },
          reviewer,
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const responded = await cell.run(
          {
            kind: "decision-respond-review",
            decisionId,
            responses: [
              {
                reviewId: "review-changes-requested",
                findingId: "finding-1",
                disposition: "rebut",
                rationale: "The first correction conflicts with the chosen tradeoff.",
                amendmentRef: null,
              },
            ],
          },
          owner,
        );
        assert.equal(responded.outcome, "applied", JSON.stringify(responded));
        const awaits = (
          JSON.parse(
            String((await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, owner)).evidence),
          ) as {
            readonly rows: readonly {
              readonly relationType: string;
              readonly targetRef: string;
              readonly state: string;
            }[];
          }
        ).rows.filter(({ relationType }) => relationType === "awaits");
        assert.deepEqual(
          awaits.map(({ targetRef, state }) => ({ targetRef, state })),
          [{ targetRef: "person/person-owner", state: "active" }],
        );
      } finally {
        await cell?.close();
        authority.close();
        removeTempRepository(rootDir);
      }
    });

    function decisionProposal() {
      return {
        kind: "decision-propose",
        body: realizedDecisionBody("Bootstrap owner review"),
        jsonInput: JSON.stringify({
          title: "Bootstrap owner review",
          question: "Can the bootstrap owner answer a review?",
          riskTier: "high",
          urgency: "high",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Answer the review" }],
          rejected: [{ id: "RJ1", text: "Ignore the review", whyNot: "Findings must be answered" }],
          claims: [{ id: "C1", text: "The owner can be awaited.", loadBearing: true }],
          fulfillments: [],
        }),
      } as const;
    }

    function receiptJson(receipt: { readonly evidence?: string }): Record<string, unknown> {
      return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
    }
  }

  // --- Consolidated from repo-bootstrap-worktree-setup.test.ts ---
  {
    const repoId = "worktree-setup-init";
    const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0, source: "unix-socket-filesystem-owner-boundary" },
    } as unknown as DaemonAuthenticationContext;
    const writer = { workspaceId: repoId, ownerId: "worktree-setup-init-test", generation: 0 };

    // dec_8B3FCCD256CAC5B0BF3CCEDE58: init detects the ecosystem once and writes the answer as a visible setting.
    test("init writes the node-modules setup for an npm workspaces repository and says how to change it", () => {
      for (const [manifest, expected] of [
        [{ private: true, workspaces: ["packages/*"] }, ["node-modules"]],
        [{ name: "single-package" }, []],
        [null, []],
      ] as const) {
        const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-init-worktree-setup-")));
        try {
          execFileSync("git", ["-C", rootDir, "init", "-q"]);
          if (manifest) writeFileSync(path.join(rootDir, "package.json"), JSON.stringify(manifest));
          const receipt = bootstrapRepo(
            resolveRepoBootstrap({ rootDir, repoId, personId: "owner", displayName: "Owner" }, auth),
            writer,
            bindWriterGenerationToken(writer),
          );
          const settings = readSettingsFacet(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8"));
          assert.deepEqual(settings.worktree.setup, expected, JSON.stringify(manifest));
          if (expected.length)
            assert.match(
              receipt.summary,
              /worktree setup: node-modules \(npm workspaces detected\)\..*ha settings update --worktree-setup <step>.*--worktree-setup none/u,
            );
          else assert.doesNotMatch(receipt.summary, /worktree setup/u);
        } finally {
          removeTempRepository(rootDir);
        }
      }
    });

    test("init selects the vertical's default artifact preset without creating project Git", () => {
      const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-init-artifact-shape-"))),
        rootDir = path.join(parent, "research"),
        defaults = resolveRepoBootstrapDefaults({ rootDir, verticalId: "office/collab" });
      mkdirSync(rootDir);
      try {
        const input = resolveRepoBootstrap(
            {
              rootDir,
              repoId,
              personId: "researcher",
              displayName: "Researcher",
              vertical: "office/collab",
            },
            auth,
          ),
          receipt = bootstrapRepo(input, writer, bindWriterGenerationToken(writer)),
          settings = readSettingsFacet(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8"));

        assert.equal(settings.defaultVertical, "office/collab");
        assert.equal(settings.defaultPreset, defaults.presetId);
        assert.equal(settings.defaultProfile, defaults.profileId);
        assert.equal(existsSync(path.join(rootDir, ".git")), false);
        assert.equal(input.outputShape, "task-package-artifact");
        assert.equal(existsSync(path.join(rootDir, "harness", ".git")), true);
        assert.equal(receipt.publication.ok, true);
      } finally {
        removeTempRepository(parent);
      }
    });

    test("init keeps the repository-diff Git default when no vertical is selected", () => {
      const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-init-code-shape-")));
      try {
        const input = resolveRepoBootstrap({ rootDir, repoId, personId: "owner", displayName: "Owner" }, auth),
          receipt = bootstrapRepo(input, writer, bindWriterGenerationToken(writer)),
          settings = readSettingsFacet(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8"));

        assert.equal(settings.defaultVertical, "software/coding");
        assert.equal(settings.defaultPreset, "standard-task");
        assert.equal(input.outputShape, "repository-diff");
        assert.equal(existsSync(path.join(rootDir, ".git")), true);
        assert.equal(receipt.publication.ok, true);
      } finally {
        removeTempRepository(rootDir);
      }
    });

    test("artifact init continues protecting the ledger inside an existing Git repository", () => {
      const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-init-artifact-existing-git-")));
      try {
        execFileSync("git", ["-C", rootDir, "init", "-q"]);
        execFileSync("git", ["-C", rootDir, "config", "user.name", "Researcher"]);
        const receipt = bootstrapRepo(
            resolveRepoBootstrap(
              {
                rootDir,
                repoId,
                personId: "researcher",
                displayName: "Researcher",
                vertical: "office/collab",
              },
              auth,
            ),
            writer,
            bindWriterGenerationToken(writer),
          ),
          ignored = readFileSync(path.join(rootDir, ".gitignore"), "utf8");

        assert.match(ignored, /^\/harness\/$/mu);
        assert.equal(existsSync(path.join(rootDir, ".git")), true);
        assert.equal(receipt.publication.ok, true);
      } finally {
        removeTempRepository(rootDir);
      }
    });
  }

  // --- Consolidated from repo-cell-lock.test.ts ---
  {
    for (const signal of ["alive", "EPERM"] as const) {
      for (const creation of [1000, 2000, 3000, "failed", "empty"] as const) {
        test(`Windows ${signal} holder creation ${creation} against lock at 2000`, (t) => {
          const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
          Object.defineProperty(process, "platform", { value: "win32" });
          t.after(() => Object.defineProperty(process, "platform", platform));
          t.mock.method(process, "kill", () => {
            if (signal === "EPERM") throw Object.assign(new Error("permission unavailable"), { code: "EPERM" });
            return true;
          });
          t.mock.method(childProcess, "execFileSync", (command, args) => {
            assert.equal(command, "powershell.exe");
            assert.match(String(args), /Get-Process -Id/);
            if (creation === "failed") throw new Error("creation query failed");
            if (creation === "empty") return "";
            return String((BigInt(creation) + 11644473600000n) * 10000n);
          });
          syncBuiltinESMExports();
          t.after(() => {
            t.mock.restoreAll();
            syncBuiltinESMExports();
          });
          const dir = mkdtempSync(path.join(tmpdir(), "ha-lock-identity-"));
          t.after(() => removeTempRepository(dir));
          const lock = path.join(dir, "writer.lock");
          writeFileSync(lock, `${process.pid}\n`);
          utimesSync(lock, new Date(2000), new Date(2000));
          if (typeof creation === "number") assert.equal(staleWriterLock(lock), creation > 2000);
          else assert.throws(() => staleWriterLock(lock), /creation query|creation time/);
        });
      }
    }

    for (const platformName of ["linux", "darwin"] as const) {
      test(`${platformName} retains a live holder despite old lock or late proc directory mtime`, (t) => {
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", { value: platformName });
        t.after(() => Object.defineProperty(process, "platform", platform));
        t.mock.method(process, "kill", () => true);
        const originalStat = fs.statSync;
        t.mock.method(fs, "statSync", (target, ...args) =>
          String(target).startsWith("/proc/") ? { mtimeMs: 3000 } : originalStat(target, ...args),
        );
        t.mock.method(childProcess, "execFileSync", () => {
          throw new Error("non-Windows query must not run");
        });
        syncBuiltinESMExports();
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
        const dir = mkdtempSync(path.join(tmpdir(), "ha-posix-lock-"));
        t.after(() => removeTempRepository(dir));
        const lock = path.join(dir, "writer.lock");
        writeFileSync(lock, `${process.pid}\n`);
        utimesSync(lock, new Date(2000), new Date(2000));
        assert.equal(staleWriterLock(lock), false);
      });
    }

    test("all lock paths retain live holders and have one concurrent claimant", async (t) => {
      const dir = mkdtempSync(path.join(tmpdir(), "ha-live-locks-"));
      t.after(() => removeTempRepository(dir));
      fs.mkdirSync(path.join(dir, "repo"));
      const root = canonicalRoot(path.join(dir, "repo"));
      const lock = await acquireWorkspaceLock(root);
      try {
        await assert.rejects(acquireWorkspaceLock(root), /writer lock is held/);
      } finally {
        await lock.close();
      }
      const flight = await acquireDaemonAutostartFlight({ userRoot: dir, daemonId: "flight" });
      const flightPath = daemonAutostartLockPath(dir, "flight");
      // A lock predating its current PID is a recycle witness on Windows, not a live-holder fixture.
      if (process.platform !== "win32") utimesSync(flightPath, new Date(2000), new Date(2000));
      try {
        assert.equal((await acquireDaemonAutostartFlight({ userRoot: dir, daemonId: "flight" })).owner, false);
      } finally {
        flight.release();
      }
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          acquireDaemonSingleton({ userRoot: dir, daemonId: "race", endpoint: "unused", probe: async () => false }),
        ),
      );
      assert.equal(outcomes.filter((outcome) => outcome.claim === "acquired").length, 1);
      const singletonPath = daemonSingletonLockPath(dir, "race");
      if (process.platform !== "win32") utimesSync(singletonPath, new Date(2000), new Date(2000));
      assert.equal(
        (
          await acquireDaemonSingleton({
            userRoot: dir,
            daemonId: "race",
            endpoint: "unused",
            probe: async () => false,
          })
        ).claim,
        "incumbent",
      );
      for (const outcome of outcomes) if (outcome.claim === "acquired") outcome.release();
    });

    for (const kind of ["workspace", "singleton", "autostart"] as const) {
      test(`${kind} Windows reuse recovery and query failure preserve the same rule`, async (t) => {
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", { value: "win32" });
        t.after(() => Object.defineProperty(process, "platform", platform));
        t.mock.method(process, "kill", () => {
          throw Object.assign(new Error("permission unavailable"), { code: "EPERM" });
        });
        let queryFails = true;
        t.mock.method(childProcess, "execFileSync", () => {
          if (queryFails) throw new Error("creation query failed");
          return String((3000n + 11644473600000n) * 10000n);
        });
        syncBuiltinESMExports();
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
        const dir = mkdtempSync(path.join(tmpdir(), "ha-shared-rule-"));
        t.after(() => removeTempRepository(dir));
        fs.mkdirSync(path.join(dir, "repo"));
        const root = canonicalRoot(path.join(dir, "repo"));
        const target =
          kind === "workspace"
            ? `${root}.harness-anything-writer.lock`
            : kind === "singleton"
              ? daemonSingletonLockPath(dir, "rule")
              : daemonAutostartLockPath(dir, "rule");
        writeFileSync(target, "4242\n");
        utimesSync(target, new Date(2000), new Date(2000));
        const acquire = () =>
          kind === "workspace"
            ? acquireWorkspaceLock(root)
            : kind === "singleton"
              ? acquireDaemonSingleton({
                  userRoot: dir,
                  daemonId: "rule",
                  endpoint: "unused",
                  probe: async () => false,
                })
              : acquireDaemonAutostartFlight({ userRoot: dir, daemonId: "rule" });
        await assert.rejects(acquire(), /creation query failed/);
        assert.equal(fs.readFileSync(target, "utf8"), "4242\n");
        queryFails = false;
        const held = await acquire();
        assert.equal(fs.readFileSync(target, "utf8"), `${process.pid}\n`);
        if ("close" in held) await held.close();
        else if ("release" in held) held.release();
      });
    }

    test("concurrent dead-holder recovery must have one singleton winner", async (t) => {
      const dir = mkdtempSync(path.join(tmpdir(), "ha-stale-race-"));
      t.after(() => removeTempRepository(dir));
      t.mock.method(process, "kill", (pid) => {
        if (pid === 4242) throw Object.assign(new Error("dead holder"), { code: "ESRCH" });
        return true;
      });
      writeFileSync(daemonSingletonLockPath(dir, "race"), "4242\n");
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          acquireDaemonSingleton({ userRoot: dir, daemonId: "race", endpoint: "unused", probe: async () => false }),
        ),
      );
      for (const outcome of outcomes) if (outcome.claim === "acquired") outcome.release();
      assert.equal(outcomes.filter((outcome) => outcome.claim === "acquired").length, 1);
    });

    test("an open failure is reported by the filesystem and cannot enter stale lock recovery", async (t) => {
      const directory = mkdtempSync(path.join(tmpdir(), "ha-lock-no-parent-"));
      t.after(() => removeTempRepository(directory));
      const missing = canonicalRoot(path.join(directory, "repo"), true);
      removeTempRepository(directory);
      await assert.rejects(acquireWorkspaceLock(missing), { code: "ENOENT" });
    });

    test("a separate writer process keeps its workspace lock during candidate attach", async (t) => {
      const dir = mkdtempSync(path.join(tmpdir(), "ha-external-writer-"));
      const root = canonicalRoot(dir);
      const entry = new URL("../src/daemon-host/repo-cell-lock.ts", import.meta.url).href;
      const child = childProcess.spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import { acquireWorkspaceLock } from ${JSON.stringify(entry)};
      const lock = await acquireWorkspaceLock(${JSON.stringify(root)});
      process.stdout.write('held');
      process.stdin.once('data', async () => { await lock.close(); process.exit(0); });
    `,
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      t.after(async () => {
        if (child.exitCode === null) {
          const exited = once(child, "exit");
          child.stdin.end("close");
          await exited;
        }
        removeTempRepository(dir);
      });
      await once(child.stdout, "data");
      await assert.rejects(acquireWorkspaceLock(root), /writer lock is held/);
      assert.equal(fs.readFileSync(`${root}.harness-anything-writer.lock`, "utf8"), `${child.pid}\n`);
    });
  }

  // --- Consolidated from repo-cell-lock-release.integration.test.ts ---
  {
    const openRepoCell = openFencedRepoCell;
    const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: process.getuid?.() ?? 0,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as unknown as DaemonAuthenticationContext;

    test("a post-initialize open failure releases the workspace lock for the next attach", async () => {
      const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-open-lock-release-"))),
        lockPath = `${rootDir}.harness-anything-writer.lock`;
      try {
        execFileSync("git", ["-C", rootDir, "init", "-q"]);
        const owner = withPolicyGroup({ actor: { principal: { personId: "owner" }, executor: null } }, "admin");
        const bootstrap = resolveRepoBootstrap(
          { rootDir, repoId: "lock-release", personId: "owner", displayName: "Owner" },
          auth,
        );
        await assert.rejects(
          openRepoCell({
            rootDir: canonicalRoot(rootDir),
            repoId: workspaceId("lock-release"),
            ownerId: "lock-release-failure",
            bootstrap: { ...bootstrap, actor: owner.actor, identityAuthorization: owner.identityAuthorization },
            killpoint: (point) => {
              if (point === "before_event_write") throw new Error("post-initialize failure");
            },
          }),
          /post-initialize failure/u,
        );
        assert.equal(existsSync(lockPath), false);
        const reopened = await openRepoCell({
          rootDir: canonicalRoot(rootDir),
          repoId: workspaceId("lock-release"),
          ownerId: "lock-release-successor",
        });
        await reopened.close();
      } finally {
        removeTempRepository(rootDir);
      }
    });

    test("repeated bare init reuses the registered repo id while its RepoCell is open", async () => {
      const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-repeated-init-"))),
        rootDir = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        request = { rootDir, repoId: "registered-id", personId: "owner", displayName: "Owner" };
      signInPolicyTestUser(userRoot, "owner", ["registered-id"], "admin");
      let host = await openDaemonHost({ daemonId: "repeated-init-first", userRoot });
      try {
        execFileSync("git", ["init", "-q", rootDir]);
        const initialized = await host.bootstrap(request, auth);
        assert.equal(initialized.outcome, "applied");
        await host.close();
        host = await openDaemonHost({ daemonId: "repeated-init-second", userRoot });
        await host.attachmentsSettled();

        const repeated = await host.bootstrap({ rootDir, personId: "owner", displayName: "Owner" }, auth);
        assert.equal(repeated.ok, true);
        assert.equal(repeated.repoId, "registered-id");
        assert.equal(repeated.summary, "This repository is already registered as registered-id and is initialized.");

        await assert.rejects(
          host.bootstrap({ ...request, repoId: "conflicting-id" }, auth),
          (error: unknown) =>
            error instanceof Error &&
            "code" in error &&
            error.code === "repository_already_registered" &&
            error.message ===
              "This repository is already registered as registered-id; " +
                "rerun without --repo-id or with --repo-id registered-id.",
        );
      } finally {
        await host.close();
        removeTempRepository(parent);
      }
    });
  }

  // --- Consolidated from repo-cell-settings.integration.test.ts ---
  {
    const actor = { principal: { personId: "settings-owner" }, executor: null } as const,
      agentActor = {
        principal: { personId: "settings-owner" },
        executor: { kind: "agent", id: "runtime-session:settings-test" },
      } as const;

    test("settings writes reject catalog-inconsistent vertical, preset, and profile selections", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-catalog-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-catalog"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-catalog-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          configPath = path.join(root, "harness/harness.yaml"),
          before = readFileSync(configPath, "utf8");
        const read = await cell.run({ kind: "settings-read" }, binding);
        assert.equal(read.outcome, "applied", JSON.stringify(read));
        const catalogSettings = (
            read as typeof read & {
              readonly settings?: Readonly<Record<string, unknown>>;
            }
          ).settings,
          initialRevision = read.revision!;
        assert.equal(catalogSettings?.locale, "en-US");
        assert.equal(Object.hasOwn(catalogSettings ?? {}, "ci"), false);
        // The seeded bootstrap settings_changed event is the only change so far, and its provenance
        // (fixture actor, not the reader) surfaces on the read receipt.
        assert.deepEqual(read.lastChanged, {
          occurredAt: "2026-08-27T00:00:00.000Z",
          actor: "person:fixture",
          revision: 1,
        });
        // dec_9DFDC635180975FDFC0CDB33D7/CH1: repository and bundled verticals share
        // resolution; an unknown vertical fails there before preset/profile selection.
        for (const [selection, code] of [
          [
            { defaultVertical: "software/coding", defaultPreset: "standard-task", defaultProfile: "prose" },
            "invalid_settings_catalog_selection",
          ],
          [
            { defaultVertical: "software/coding", defaultPreset: "unknown-preset", defaultProfile: "baseline" },
            "invalid_settings_catalog_selection",
          ],
          [
            { defaultVertical: "other/vertical", defaultPreset: "standard-task", defaultProfile: "baseline" },
            "missing_vertical",
          ],
        ] as const) {
          const rejected = await cell.run(
            {
              kind: "settings-update",
              ...selection,
              idempotencyKey: `reject-${selection.defaultVertical}-${selection.defaultPreset}-${selection.defaultProfile}`,
            },
            binding,
          );
          assert.equal(rejected.outcome, "op_rejected");
          assert.equal(rejected.code, code);
          assert.equal(readFileSync(configPath, "utf8"), before);
          const unchanged = await cell.run({ kind: "settings-read" }, binding);
          assert.equal(unchanged.revision, initialRevision);
          assert.deepEqual(unchanged.settings, catalogSettings);
        }

        const repositoryUpdate = {
            kind: "settings-update",
            defaultVertical: "software/coding",
            defaultPreset: "docs-task",
            defaultProfile: "baseline",
            expectedVersion: initialRevision,
            idempotencyKey: "valid-settings-selection",
          } as const,
          [applied, stale] = await Promise.all([
            cell.run(repositoryUpdate, binding),
            cell.run(
              {
                kind: "settings-update",
                reviewReturnBudget: 9,
                expectedVersion: initialRevision,
                idempotencyKey: "stale-settings-update",
              },
              binding,
            ),
          ]);
        assert.equal(applied.outcome, "applied", JSON.stringify({ applied, cellStatus: cell.status() }));
        assert.equal(applied.status, "accepted_durable");
        const receiptFields = new Set([...WRITE_RECEIPT_SCHEMA.required, ...WRITE_RECEIPT_SCHEMA.optional]);
        assert.deepEqual(
          validateWriteReceipt(Object.fromEntries(Object.entries(applied).filter(([key]) => receiptFields.has(key)))),
          [],
        );
        assert.deepEqual(applied.updatedProjection, {
          kind: "settings",
          ref: "settings/repository",
          revision: applied.revision,
        });
        assert.equal(stale.outcome, "op_rejected");
        assert.equal(stale.code, "revision_conflict");
        assert.deepEqual(stale.unmetCriteria, [
          {
            ref: "settings/singleton-revision",
            failureCode: "revision_conflict",
            explain: "When supplied, expectedVersion matches the current Settings singleton revision.",
          },
        ]);
        const visible = await cell.run(
          { kind: "receipt-show", opId: applied.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
          binding,
        );
        assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible));
        assert.deepEqual(validateReceiptAcceptance(visible as unknown as Record<string, unknown>), []);
        assert.match(readFileSync(configPath, "utf8"), /defaultPreset: docs-task[\s\S]*defaultProfile: baseline/u);
        const eventStore = makeTaskEventReader({ repoId: "settings-catalog", rootDir: root }),
          audited = eventStore.readEvent(applied.opId);
        assert.equal(audited?.schema, "settings-event/v1");
        if (audited?.schema === "settings-event/v1") {
          assert.deepEqual(audited.actor, actor);
          assert.equal(audited.payload.settings.defaultPreset, "docs-task");
        }

        const eventCount = eventStore.read().events.filter((event) => event.schema === "settings-event/v1").length,
          replayed = await cell.run(repositoryUpdate, binding);
        assert.equal(replayed.outcome, "applied", JSON.stringify(replayed));
        assert.equal(replayed.opId, applied.opId);
        assert.equal(replayed.revision, applied.revision);
        assert.equal(
          eventStore.read().events.filter((event) => event.schema === "settings-event/v1").length,
          eventCount,
        );

        // After the write, the attribution line follows the latest settings_changed event rather than
        // the bootstrap seed: principal actor and the event's own workspace revision.
        const attributed = await cell.run({ kind: "settings-read" }, binding);
        assert.equal(attributed.outcome, "applied", JSON.stringify(attributed));
        assert.deepEqual(attributed.lastChanged, {
          occurredAt: audited!.occurredAt,
          actor: "person:settings-owner",
          revision: applied.revision,
        });
        const guiRead = (await cell.read("repo.settings.read")) as { readonly lastChanged: unknown };
        assert.deepEqual(guiRead.lastChanged, attributed.lastChanged);

        const currentRevision = applied.revision!,
          unchanged = await cell.run(
            {
              kind: "settings-update",
              defaultPreset: "docs-task",
              expectedVersion: currentRevision,
              idempotencyKey: "unchanged-settings-selection",
            },
            binding,
          ),
          budgetApplied = await cell.run(
            {
              kind: "settings-update",
              reviewReturnBudget: 5,
              agendaPinLimit: 12,
              expectedVersion: currentRevision,
              idempotencyKey: "budget-settings",
            },
            binding,
          );
        assert.equal(unchanged.outcome, "no_changes", JSON.stringify(unchanged));
        assert.equal(unchanged.code, "no_changes");
        assert.equal(unchanged.origin, "daemon");
        assert.equal(budgetApplied.outcome, "applied", JSON.stringify(budgetApplied));
        const settings = (await cell.read("repo.settings.read")) as {
          readonly settings: Readonly<Record<string, unknown>>;
          readonly values: Readonly<Record<string, unknown>>;
        };
        assert.equal(settings.settings.reviewReturnBudget, 5);
        // The fixture document still carries the retired walFlush block; it is not a setting anymore.
        assert.equal(Object.hasOwn(settings.settings, "walFlush"), false);
        // settings read 附带 kernel 拍平的 action 值面:键 = 动作契约字段,GUI 设置表单据此回填。
        assert.equal(settings.values.reviewReturnBudget, 5);
        assert.equal(settings.values.agendaPinLimit, 12);
        assert.equal(Object.hasOwn(settings.values, "walFlushEvents"), false);
        assert.equal(typeof settings.values.defaultVertical, "string");
        const flushed = await cell.run(
          { kind: "receipt-show", opId: budgetApplied.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
          binding,
        );
        assert.equal(flushed.wait?.state, "satisfied", JSON.stringify(flushed));
        const written = readFileSync(configPath, "utf8");
        assert.match(written, /reviewReturnBudget: 5/u);
        // A save leaves the retired block's lines exactly where the older repository had them.
        assert.match(
          written,
          /  walFlush:\n    adaptive: true\n    events: 256\n    bytes: 8388608\n    milliseconds: 2000\n/u,
        );

        const beforeLocalRevision = eventStore.readHead()!.revision,
          localApplied = await cell.run(
            { kind: "settings-update", locale: "zh-CN", idempotencyKey: "local-settings-update" },
            binding,
          );
        assert.equal(localApplied.outcome, "applied", JSON.stringify(localApplied));
        assert.equal(eventStore.readHead()!.revision, beforeLocalRevision);
        assert.deepEqual(localApplied.effects, ["settings-local/locale_changed"]);
        for (const guiTerminalBrowser of ["system", "embedded"] as const) {
          const changed = await cell.run(
            { kind: "settings-update", guiTerminalBrowser, idempotencyKey: `terminal-browser-${guiTerminalBrowser}` },
            binding,
          );
          assert.equal(changed.outcome, "applied", JSON.stringify(changed));
          const reread = await cell.run({ kind: "settings-read" }, binding);
          assert.equal(
            (reread.settings as { gui: { terminalBrowser: string } }).gui.terminalBrowser,
            guiTerminalBrowser,
          );
          assert.equal(eventStore.readHead()!.revision, beforeLocalRevision);
          assert.equal(readFileSync(configPath, "utf8"), written);
        }
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    test("settings update --gates-from-document mints authored harness.yaml gate mappings into the entity", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-gates-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-gates"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-gates-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          configPath = path.join(root, "harness/harness.yaml"),
          before = await cell.run({ kind: "settings-read" }, binding);
        assert.equal(before.outcome, "applied", JSON.stringify(before));
        assert.deepEqual(
          (before as typeof before & { readonly settings?: { readonly gates?: unknown } }).settings?.gates,
          [],
        );

        // The authored document is the user-facing declaration surface: editing harness.yaml and
        // running the write path is how an already-initialized repository declares gates.
        writeFileSync(
          configPath,
          `${readFileSync(configPath, "utf8")}  gates:\n    lint:\n      adapter: research/check\n` +
            "      appliesTo: code\n    contract: none\n",
        );
        const applied = await cell.run(
          { kind: "settings-update", gatesFromDocument: true, idempotencyKey: "gates-import" },
          binding,
        );
        assert.equal(applied.outcome, "applied", JSON.stringify(applied));
        const after = await cell.run({ kind: "settings-read" }, binding);
        assert.deepEqual(
          (after as typeof after & { readonly settings?: { readonly gates?: unknown } }).settings?.gates,
          [
            {
              gateId: "lint",
              adapter: "research/check",
              appliesTo: "code",
            },
            { gateId: "contract", adapter: "none" },
          ],
        );
        // The facet write is symmetric: the canonical writer renders the block it parsed.
        assert.match(
          readFileSync(configPath, "utf8"),
          /  gates:\n    lint:\n      adapter: research\/check\n[\s\S]*    contract: none\n/u,
        );

        // An unreadable gates block is a typed rejection, never a partial write.
        writeFileSync(configPath, `${readFileSync(configPath, "utf8")}    lint: research/check\n`);
        const rejected = await cell.run(
          { kind: "settings-update", gatesFromDocument: true, idempotencyKey: "gates-import-bad" },
          binding,
        );
        assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
        assert.equal(rejected.code, "invalid_command");
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    test("settings update gatesDraft splices the declared facet into the authored document and mints it", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-gates-draft-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-gates-draft"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-gates-draft-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          configPath = path.join(root, "harness/harness.yaml"),
          before = await cell.run({ kind: "settings-read" }, binding);
        assert.equal(before.outcome, "applied", JSON.stringify(before));
        assert.deepEqual(
          (before as typeof before & { readonly settings?: { readonly gates?: unknown } }).settings?.gates,
          [],
        );

        // The structured edit surface declares a draft of the authored settings.gates facet; the
        // ingress splices it into harness.yaml and mints the entity value from the document — same
        // provenance as --gates-from-document, with the facet bytes supplied instead of edited on disk.
        const gatesDraft = [
            {
              gateId: "lint",
              adapter: "research/check",
              appliesTo: "code",
              mandatorySignoff: true,
            },
            { gateId: "contract", adapter: "none" },
          ],
          applied = await cell.run({ kind: "settings-update", gatesDraft, idempotencyKey: "gates-draft" }, binding);
        assert.equal(applied.outcome, "applied", JSON.stringify(applied));
        const after = await cell.run({ kind: "settings-read" }, binding);
        assert.deepEqual(
          (after as typeof after & { readonly settings?: { readonly gates?: unknown } }).settings?.gates,
          gatesDraft,
        );
        const visible = await cell.run(
          { kind: "receipt-show", opId: applied.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
          binding,
        );
        assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible));
        assert.match(
          readFileSync(configPath, "utf8"),
          /  gates:\n    lint:\n      adapter: research\/check\n[\s\S]*mandatorySignoff: true\n[\s\S]*    contract: none\n/u,
        );

        // An unchanged draft compiles to no-changes.
        const unchanged = await cell.run(
          { kind: "settings-update", gatesDraft, idempotencyKey: "gates-draft-unchanged" },
          binding,
        );
        assert.equal(unchanged.outcome, "no_changes", JSON.stringify(unchanged));

        // Combinations the document cannot carry are typed rejections, never silent rewrites.
        for (const [idempotencyKey, action] of [
          [
            "gates-draft-governance",
            {
              kind: "settings-update",
              gatesDraft: [
                { gateId: "lint", adapter: "manual-attest", appliesTo: "submission", allowOverride: "true" },
              ],
              idempotencyKey: "gates-draft-governance",
            },
          ],
          [
            "gates-draft-none-fields",
            {
              kind: "settings-update",
              gatesDraft: [{ gateId: "lint", adapter: "none", appliesTo: "code" }],
              idempotencyKey: "gates-draft-none-fields",
            },
          ],
          [
            "gates-draft-both",
            { kind: "settings-update", gatesFromDocument: true, gatesDraft, idempotencyKey: "gates-draft-both" },
          ],
          ["gates-draft-shape", { kind: "settings-update", gatesDraft: "ci", idempotencyKey: "gates-draft-shape" }],
        ] as const) {
          const rejected = await cell.run(action, binding);
          assert.equal(rejected.outcome, "op_rejected", `${idempotencyKey}: ${JSON.stringify(rejected)}`);
          assert.equal(rejected.code, "invalid_command", idempotencyKey);
        }
        const stable = await cell.run({ kind: "settings-read" }, binding);
        assert.deepEqual(
          (stable as typeof stable & { readonly settings?: { readonly gates?: unknown } }).settings?.gates,
          gatesDraft,
        );
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    test("settings update commits an authored harness.yaml that drifted from the ledger with equal settings", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-authored-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-authored"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-authored-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          configPath = path.join(root, "harness/harness.yaml"),
          authored = readFileSync(configPath, "utf8"),
          // Same settings, different text: the kind of drift that left the ledger permanently dirty.
          diverged = authored.replace("  walFlush:", "  # operator note\n  walFlush:");
        writeFileSync(configPath, diverged);
        assert.equal(
          execFileSync("git", ["-C", root, "status", "--short", "--", "harness/harness.yaml"], {
            encoding: "utf8",
          }).trim(),
          "M harness/harness.yaml",
        );

        const applied = await cell.run({ kind: "settings-update", idempotencyKey: "authored-absorb" }, binding);
        assert.equal(applied.outcome, "applied", JSON.stringify(applied));
        const visible = await cell.run(
          { kind: "receipt-show", opId: applied.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
          binding,
        );
        assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible));
        // The authored bytes are now the committed document: worktree unchanged and clean.
        assert.equal(readFileSync(configPath, "utf8"), diverged);
        assert.equal(
          execFileSync("git", ["-C", root, "status", "--short", "--", "harness/harness.yaml"], {
            encoding: "utf8",
          }).trim(),
          "",
        );
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    test("settings writes from a runtime executor are refused and must escalate to the principal", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-principal-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-principal"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-principal-test",
        });
        const agent = withPolicyGroup({ actor: agentActor, source: "local" as const }, "admin"),
          configPath = path.join(root, "harness/harness.yaml"),
          before = readFileSync(configPath, "utf8");
        // Reads stay open to runtime actors; only the write path is principal-gated.
        const read = await cell.run({ kind: "settings-read" }, agent);
        assert.equal(read.outcome, "applied", JSON.stringify(read));

        const eventStore = makeTaskEventReader({ repoId: "settings-principal", rootDir: root }),
          settingsEvents = () =>
            eventStore.read().events.filter((event) => event.schema === "settings-event/v1").length,
          refused = await cell.run(
            { kind: "settings-update", defaultPreset: "docs-task", idempotencyKey: "agent-settings-update" },
            agent,
          );
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.code, "settings_write_requires_principal");
        assert.match(refused.rejectionExplanation ?? "", /dispatching principal/u);
        assert.equal(readFileSync(configPath, "utf8"), before);
        assert.equal(settingsEvents(), 1, "the refused write must not append a settings_changed event");

        // The same write from the principal (no executor) still applies.
        const applied = await cell.run(
          { kind: "settings-update", defaultPreset: "docs-task", idempotencyKey: "principal-settings-update" },
          withPolicyGroup({ actor, source: "local" as const }, "admin"),
        );
        assert.equal(applied.outcome, "applied", JSON.stringify(applied));
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    function initRepo(root: string): void {
      cloneGoldenGitRepo(root, { variant: "basic" });
      mkdirSync(path.join(root, "harness"), { recursive: true });
      writeFileSync(
        path.join(root, "harness/harness.yaml"),
        [
          "schema: harness-anything/v1",
          "name: settings-catalog-test",
          "layout:",
          "  authoredRoot: harness",
          "  localRoot: .harness",
          "settings:",
          "  defaultVertical: software/coding",
          "  defaultPreset: standard-task",
          "  defaultProfile: baseline",
          // What init wrote before walFlush was retired; older repositories still carry these lines.
          "  walFlush:",
          "    adaptive: true",
          "    events: 256",
          "    bytes: 8388608",
          "    milliseconds: 2000",
          "  locale: en-US",
          "  scaffolds:",
          "    task: governance/task-scaffold.json",
          "    repository: governance/repository-scaffold.json",
          "",
        ].join("\n"),
      );
      git(root, "add", "harness/harness.yaml");
      git(root, "commit", "--quiet", "-m", "fixture");
    }

    function git(root: string, ...args: string[]): void {
      execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    }

    test("settingsLastChanged uses the canonical projection cut without scanning the store", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-last-changed-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-perf"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-perf-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
        // Trigger an update so we have a distinct settings_changed event
        await cell.run(
          {
            kind: "settings-update",
            defaultPreset: "standard-task",
            defaultProfile: "baseline",
            expectedVersion: 1,
            idempotencyKey: "settings-perf-test-update",
          },
          binding,
        );
        const read = (await cell.read("repo.settings.read")) as { readonly lastChanged: unknown };
        assert.ok(read.lastChanged);

        // 1. Projection-assisted fast lookup
        const store = makeTaskEventStore({ repoId: workspaceId("settings-perf"), rootDir: canonicalRoot(root) });
        const projection = makeTaskProjection({ rootDir: canonicalRoot(root), eventStore: store });
        try {
          const fastAttribution = settingsLastChanged(projection);
          assert.deepEqual(fastAttribution, read.lastChanged);

          // An uninitialized projection has no settings event.
          assert.equal(settingsLastChanged({ readSettingsEvent: () => null }), "initial");
        } finally {
          projection.close();
          await store.drain();
        }
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    // GUI 修订令牌契约(task_abfd845f39b26fc9da3d8ca9e9):repo.settings.read 携带与写路径
    // 同源的 Settings singleton 行修订,GUI 以它作 expectedVersion。三类行为都在 cell 层锁定:
    // 非 settings 事件不移动令牌、写后令牌前进且链式提交成功、陈旧令牌仍被拒。
    test("repo.settings.read carries the write-path singleton revision as the GUI optimistic token", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-token-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-token"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-token-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
        const readToken = async (): Promise<number> => {
          const read = (await cell.read("repo.settings.read")) as {
            readonly revision: number;
            readonly lastChanged: { readonly revision: number } | "initial";
          };
          assert.ok(Number.isSafeInteger(read.revision));
          return read.revision;
        };

        // 非 settings 事件(决策提案)落在最后一次 settings 变更之后,令牌不动:
        // 拿事件前读到的 revision 仍能保存——事件修订(attribution)与行修订(令牌)不再互相冒充。
        const before = await readToken();
        const proposed = await cell.run(decisionProposal(), binding);
        assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
        assert.equal(await readToken(), before);
        const first = await cell.run(
          {
            kind: "settings-update",
            reviewReturnBudget: 5,
            expectedVersion: before,
            idempotencyKey: "settings-token-first",
          },
          binding,
        );
        assert.equal(first.outcome, "applied", JSON.stringify(first));

        // 连续两次快速提交:GUI 在回执后立即用回执修订顶新缓存,第二次提交带新令牌;
        // 写后的 read.revision 就是那份新令牌。带写前旧令牌的提交仍然被拒(真并发保护)。
        const afterFirst = await readToken();
        assert.equal(afterFirst, first.revision);
        const second = await cell.run(
          {
            kind: "settings-update",
            reviewReturnBudget: 6,
            expectedVersion: afterFirst,
            idempotencyKey: "settings-token-second",
          },
          binding,
        );
        assert.equal(second.outcome, "applied", JSON.stringify(second));
        const stale = await cell.run(
          {
            kind: "settings-update",
            reviewReturnBudget: 7,
            expectedVersion: before,
            idempotencyKey: "settings-token-stale",
          },
          binding,
        );
        assert.equal(stale.outcome, "op_rejected");
        assert.equal(stale.code, "revision_conflict");
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    function decisionProposal() {
      return {
        kind: "decision-propose",
        body: "# Settings token behavior\n\n## 背景\n\nNon-settings events must not move the settings token.\n\n## 权衡\n\nRow revision versus event attribution.\n\n## 结论\n\nThe token stays on the singleton row revision.\n",
        jsonInput: JSON.stringify({
          title: "Settings token stays on the singleton row",
          question: "Do non-settings events move the settings optimistic token?",
          riskTier: "medium",
          urgency: "low",
          vertical: "default",
          preset: "default",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "The token does not move" }],
          rejected: [{ id: "RJ1", text: "The token follows every event", whyNot: "It would reject every save" }],
          claims: [],
          fulfillments: [],
        }),
      } as const;
    }

    // 评审 review-dispatch_e3e70b3b ①:harness.yaml 被其他写入改动后(台账侧的 doc 写与
    // 文件侧的操作者/工具改动),用改动前读到的令牌保存设置不报 revision_conflict——
    // 令牌只跟 settings singleton 行修订走,与文档世界的其他变化解耦。
    test("settings saves keep their token across doc writes and harness.yaml edits by other writers", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-settings-foreign-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(root);
        cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("settings-foreign"),
          rootDir: canonicalRoot(root),
          ownerId: "settings-foreign-test",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
        const readToken = async (): Promise<number> => {
          const read = (await cell.read("repo.settings.read")) as { readonly revision: number };
          assert.ok(Number.isSafeInteger(read.revision));
          return read.revision;
        };

        const token = await readToken();
        // 台账侧的「其他写入」:task plan/closeout 同族的 doc 写落在 harness 树的其他文档上
        // (harness.yaml 本身归 workspace-config 路由,doc 通道不能认领——改动后 dry-run 即拦)。
        mkdirSync(path.join(root, "harness/context"), { recursive: true });
        writeFileSync(path.join(root, "harness/context/notes.md"), "# Notes\n\nforeign write\n");
        const docSubmitted = await cell.run({ kind: "doc-submit", paths: ["context/notes.md"] }, binding);
        assert.equal(docSubmitted.outcome, "applied", JSON.stringify(docSubmitted));
        // 文件侧的「其他写入」:操作者/工具直接改 authored harness.yaml(等值漂移,非 settings
        // 事件);doc 通道拒绝认领它,这份改动只能经 settings 入口进账。
        const configPath = path.join(root, "harness/harness.yaml");
        writeFileSync(
          configPath,
          readFileSync(configPath, "utf8").replace("  walFlush:", "  # operator note\n  walFlush:"),
        );
        const workspaceDryRun = await cell.run({ kind: "doc-dry-run", paths: ["harness.yaml"] }, binding);
        assert.match(String(workspaceDryRun.evidence), /"path":"harness\.yaml"/u);
        assert.match(String(workspaceDryRun.evidence), /path is owned by workspace-config/u);
        // 两类其他写入都不移动 singleton 行修订:改动前的令牌照常保存,文件漂移由编译器吸收。
        assert.equal(await readToken(), token);
        const applied = await cell.run(
          {
            kind: "settings-update",
            reviewReturnBudget: 5,
            expectedVersion: token,
            idempotencyKey: "settings-foreign-token",
          },
          binding,
        );
        assert.equal(applied.outcome, "applied", JSON.stringify(applied));
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });

    test("project command interception settings persist through the principal-owned writer and reject invalid updates", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-command-interception-settings-"));
      initRepo(root);
      const cell = await openGoldenBootstrappedRepoCell({
          repoId: workspaceId("interception-settings"),
          rootDir: canonicalRoot(root),
          ownerId: "interception-settings",
        }),
        owner = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        rules = [
          { id: "no-publish", pattern: "npm publish" },
          { id: "no-release", pattern: "scripts/release", agent: "sol" },
        ];
      try {
        const changed = await cell.run({ kind: "settings-update", runtimeCommandInterceptions: rules }, owner);
        assert.equal(changed.outcome, "applied", JSON.stringify(changed));
        const read = await cell.run({ kind: "settings-read" }, owner);
        assert.deepEqual(
          (read.settings as { runtime: { commandInterceptions: unknown } }).runtime.commandInterceptions,
          rules,
        );
        const invalid = await cell.run(
          { kind: "settings-update", runtimeCommandInterceptions: [{ id: "broken", pattern: "[" }] },
          owner,
        );
        assert.equal(invalid.outcome, "op_rejected", JSON.stringify(invalid));
        const agent = await cell.run(
          { kind: "settings-update", runtimeCommandInterceptions: [] },
          withPolicyGroup({ actor: agentActor, source: "local" as const }, "admin"),
        );
        assert.equal(agent.outcome, "op_rejected", JSON.stringify(agent));
        assert.deepEqual(
          (
            (await cell.run({ kind: "settings-read" }, owner)).settings as {
              runtime: { commandInterceptions: unknown };
            }
          ).runtime.commandInterceptions,
          rules,
        );
      } finally {
        await cell.close();
        removeTempRepository(root);
      }
    });
  }
});

// --- Consolidated from repository-base-ref.test.ts ---
describe("repository-base-ref", () => {
  const cases = createRepositoryBaseRefCases();
  test("a declared local delivery ref cuts the task from main when origin/main has unrelated history", cases.case0);
  test("an unresolved declared delivery ref refuses checkout instead of choosing origin/main", cases.case1);
  test("a declared remote delivery ref takes precedence over origin/HEAD", cases.case2);
});

// --- Consolidated from retired-settings-migration.integration.test.ts ---
describe("retired-settings-migration", () => {
  const cases = createRetiredSettingsMigrationCases();
  test("attach applies retired settings migration without a manual command and is idempotent", cases.case0);
  test("attach records a separate step for retired review thresholds", cases.case1);
  test("historical vertical declarations remain readable after hosted CI retirement", cases.case2);
});

// --- Consolidated from settings-entity-initialization.integration.test.ts ---
describe("settings-entity-initialization", () => {
  const cases = createSettingsEntityInitializationCases();
  test("a ledger that never minted Settings reports a missing entity with the command that creates it", cases.case0);
  test("a locale-only update mints Settings from the authored harness.yaml instead of deadlocking", cases.case1);
  test("minting Settings preserves an existing machine-local preferences file byte for byte", cases.case2);
  test("a rejected settings update leaves no settings event and no local preference change", cases.case3);
  test("a malformed authored settings facet names itself instead of failing codelessly", cases.case4);
  test("a ledger that already accepted Settings is never re-initialized from the worktree copy", cases.case5);
  test("projection rebuild cannot mint Settings on behalf of an agent executor", cases.case6);
  test("ha init still mints Settings as the owner's agent, because repo-bootstrap authorizes it", cases.case7);
});
