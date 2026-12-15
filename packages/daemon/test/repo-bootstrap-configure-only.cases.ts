// Consolidated test case bodies for repo-bootstrap-configure-only.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  type CanonicalEventStore,
  INITIAL_SETTINGS_V1,
  normalizeHistoricalVerticalDocument,
  type PersistedCanonicalEventV1,
  writeRepositorySettingsFacet,
} from "@harness-anything/kernel";
import { applyAttachMigrations, makeTaskEventReader, openPersistentWriterEpoch } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { resolveRepoBootstrap } from "../src/daemon-host/repo-bootstrap.ts";
import { observeDeliveryBaseline } from "../src/daemon-host/repo-cell-proof.ts";
import { remoteDefaultBranch, repositoryBaseRef } from "../src/daemon-host/schedule-occurrence-workspace.ts";
import { checkoutTaskWorktree } from "../src/daemon-host/task-worktree.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { noWorktreeSetup } from "../src/daemon-host/worktree-setup.ts";
import { initRepo } from "./doc-sync-slice-a.fixtures.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openFencedRepoCell } from "./repo-settings.fixture.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createRepositoryBaseRefCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  case0 = async (t) => {
    const root = repository(t),
      main = git(root, "rev-parse", "main");
    declareTarget(root, "refs/heads/main");
    // Neither the checked-out branch nor origin/HEAD is the declared delivery baseline.
    git(root, "switch", "-qc", "maintenance");
    commit(root, "maintenance.txt");
    assert.equal(spawnSync("git", ["-C", root, "merge-base", "main", "origin/main"]).status, 1);
    assert.equal(repositoryBaseRef(root), "refs/heads/main");
    assert.equal(remoteDefaultBranch(root), "origin/main", "published-main judgments still use the remote copy");
    const branch = "task-local-target",
      checkout = await checkoutTaskWorktree(root, branch, { branch, path: `.worktrees/${branch}` }, noWorktreeSetup());
    assert.ok(checkout);
    assert.equal(checkout.baseRef, "refs/heads/main");
    assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), main);
    assert.equal(existsSync(path.join(checkout.cwd, "legacy.txt")), false);
    commit(checkout.cwd, "delivery.txt");
    git(root, "switch", "-q", "main");
    commit(root, "advanced.txt");
    assert.deepEqual(observeDeliveryBaseline(root, branch), { kind: "commit", commitSha: main });
    assert.equal(repositoryBaseRef(checkout.cwd), "refs/heads/main", "linked worktrees read the same declaration");
  };

  case1 = async (t) => {
    const root = repository(t),
      branch = "task-missing-target",
      binding = { branch, path: `.worktrees/${branch}` };
    declareTarget(root, "refs/heads/missing");
    assert.throws(() => repositoryBaseRef(root), /delivery\.targetRef.*refs\/heads\/missing.*commit/u);
    await assert.rejects(
      checkoutTaskWorktree(root, branch, binding, noWorktreeSetup()),
      (error: Error & { code?: string; reason?: string }) => {
        assert.equal(error.code, "worktree_base_unavailable");
        assert.equal(error.reason, "no_resolvable_default_base");
        assert.match(error.message, /delivery\.targetRef.*refs\/heads\/missing.*commit/u);
        return true;
      },
    );
    assert.equal(existsSync(path.join(root, binding.path)), false);
    assert.equal(git(root, "branch", "--list", branch), "");
    assert.equal(remoteDefaultBranch(root), "origin/main");
  };

  case2 = async (t) => {
    const root = repository(t),
      main = git(root, "rev-parse", "main");
    git(root, "push", "-q", "origin", "main:release");
    declareTarget(root, "refs/remotes/origin/release");
    assert.equal(repositoryBaseRef(root), "refs/remotes/origin/release");
    const branch = "task-remote-target",
      checkout = await checkoutTaskWorktree(root, branch, { branch, path: `.worktrees/${branch}` }, noWorktreeSetup());
    assert.ok(checkout);
    assert.equal(checkout.baseRef, "refs/remotes/origin/release");
    assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), main);
    assert.equal(remoteDefaultBranch(root), "origin/main");
  };

  function repository(t: TestContext): string {
    const base = mkdtempSync(path.join(tmpdir(), "ha-declared-base-")),
      root = path.join(base, "repo"),
      remote = path.join(base, "origin.git");
    t.after(() => removeTempRepository(base));
    git(base, "init", "--bare", "-q", "-b", "main", remote);
    git(base, "init", "-q", "-b", "main", root);
    git(root, "config", "user.name", "Baseline Test");
    git(root, "config", "user.email", "baseline@example.invalid");
    git(root, "config", "commit.gpgsign", "false");
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.worktrees/\n");
    commit(root, "current.txt");
    git(root, "switch", "--orphan", "legacy");
    commit(root, "legacy.txt");
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-q", "origin", "legacy:main");
    git(root, "remote", "set-head", "origin", "main");
    git(root, "switch", "-q", "main");
    return root;
  }

  function declareTarget(root: string, targetRef: string): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness", "harness.yaml"),
      writeRepositorySettingsFacet("schema: harness-anything/v1\nname: baseline-test\n", {
        ...INITIAL_SETTINGS_V1,
        delivery: { ...INITIAL_SETTINGS_V1.delivery, targetRef },
      }),
    );
  }

  function commit(root: string, file: string): void {
    writeFileSync(path.join(root, file), `${file}\n`);
    git(root, "add", "-A");
    git(root, "commit", "-qm", file);
  }

  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  return { case0, case1, case2 };
}

export function createRetiredSettingsMigrationCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  function event(schema: string, payload: unknown, opId: string): PersistedCanonicalEventV1 {
    return {
      schema,
      eventId: `event-${opId}`,
      workspaceRevision: 1,
      opId,
      type: schema === "settings-event/v1" ? "settings_changed" : "vertical_declaration_changed",
      actor: { principal: { personId: "fixture" }, executor: null },
      source: "local",
      occurredAt: "2026-10-20T00:00:00.000Z",
      payload,
    } as unknown as PersistedCanonicalEventV1;
  }

  function fakeStore(initial: readonly PersistedCanonicalEventV1[]) {
    const events = [...initial];
    const store = {
      readHead: () =>
        events.length === 0
          ? null
          : { revision: events.length, opId: events.at(-1)!.opId, eventDigest: `sha256:${"0".repeat(64)}` },
      readEvent: (opId: string) => events.find((candidate) => candidate.opId === opId) ?? null,
      queryEvents: ({ limit }: { readonly limit: number }) => events.slice(0, limit),
      readBatch: (cursor: string | null, maxItems: number) => {
        const start = cursor === null ? 0 : Number(cursor),
          page = events.slice(start, start + maxItems),
          next = start + page.length;
        return {
          sourceRevision: events.length,
          events: page,
          cursor: page.length > 0 ? String(next) : cursor,
          done: next >= events.length,
          accessedItems: page.length,
        };
      },
      append: ({ event: next }: { readonly event: PersistedCanonicalEventV1 }) => {
        events.push(next);
        return {};
      },
    } as unknown as CanonicalEventStore;
    return { store, events };
  }

  case0 = () => {
    const { store, events } = fakeStore([
      event(
        "settings-event/v1",
        { settings: { ci: { workflows: ["retired"] }, gates: [{ adapter: "github-actions" }] } },
        "old-settings",
      ),
    ]);
    assert.deepEqual(applyAttachMigrations({ store, now: () => "2026-10-20T00:00:01.000Z" }).applied, ["settings.ci"]);
    assert.equal(events.length, 2);
    assert.deepEqual(applyAttachMigrations({ store }).applied, []);
    assert.equal(events.length, 2);
  };

  case1 = () => {
    const { store, events } = fakeStore([
      event(
        "settings-event/v1",
        { settings: { review: { thresholds: { correctness: 80, migration: 85, securityAuth: 90 } } } },
        "old-review-thresholds",
      ),
    ]);
    assert.deepEqual(applyAttachMigrations({ store, now: () => "2026-10-20T00:00:01.000Z" }).applied, [
      "settings.review.thresholds",
    ]);
    assert.equal(events.length, 2);
  };

  case2 = () => {
    assert.deepEqual(
      normalizeHistoricalVerticalDocument({
        schema: "repository-vertical-declaration/v1",
        definition: {
          completion: {
            sources: { ci: { kind: "github-actions" } },
            gates: { ci: { source: "ci" } },
          },
        },
      }),
      { schema: "repository-vertical-declaration/v1", definition: { completion: { sources: {}, gates: {} } } },
    );
  };
  return { case0, case1, case2 };
}

export function createSettingsEntityInitializationCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  let case5!: Wave13CaseFn;
  let case6!: Wave13CaseFn;
  let case7!: Wave13CaseFn;
  // Typed through the sanctioned fixture, never through packages/daemon/src/repo-cell directly:
  // the import-boundary gate requires tests to obtain repositories from this fixture.
  type OpenedCell = Awaited<ReturnType<typeof openFencedRepoCell>>;

  // 2026-10-23 实测的 brain-os-frontend:台账是当前一代(revision 793),但 793 个事件里没有一条
  // settings-event/v1,harness.yaml 也从未入账。设置读取因此报 projection_pending,提示去执行一个
  // 根本不存在的仓库动作 `bootstrap`——而 witness 数据里它真正缺的是 settings 实体本身。
  const owner = withPolicyGroup(
    {
      actor: { principal: { personId: "settings-entity-owner" }, executor: null },
      source: "local" as const,
    },
    "admin",
  );

  const agent = withPolicyGroup(
    {
      actor: {
        principal: { personId: "settings-entity-owner" },
        executor: { kind: "agent", id: "settings-entity-agent" },
      },
      source: "local" as const,
    },
    "admin",
  );

  /** A locale that is NOT the declared default, so "the default was written" cannot pass as success. */
  const MACHINE_LOCALE = "zh-CN";

  const MACHINE_LOCAL_DOCUMENT = {
    schema: "settings-local/v1",
    locale: MACHINE_LOCALE,
    gui: { connectTimeoutMs: 9_000, requestTimeoutMs: 45_000 },
  };

  /** A current-generation ledger carrying history but no settings event — the brain-os shape. */
  async function openLedgerWithoutSettings(rootDir: string, repoId: string, authoredSettings?: string) {
    initRepo(rootDir);
    if (authoredSettings !== undefined) authorSettings(rootDir, authoredSettings);
    const cell = await openFencedRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: `${repoId}-cell`,
    });
    assert.equal(
      await settingsEventCount(rootDir, repoId),
      0,
      "the fixture must start from a ledger that never minted Settings",
    );
    return cell;
  }

  async function settingsEventCount(rootDir: string, repoId: string): Promise<number> {
    const reader = makeTaskEventReader({ repoId: workspaceId(repoId), rootDir: canonicalRoot(rootDir) });
    try {
      return reader.read().events.filter((event) => event.schema === "settings-event/v1").length;
    } finally {
      await reader.drain();
    }
  }

  /** A machine that already holds its own preferences: this is what the mint must never overwrite. */
  function seedMachineLocalSettings(rootDir: string): string {
    const localPath = path.join(rootDir, ".harness", "settings.local.json");
    mkdirSync(path.dirname(localPath), { recursive: true });
    writeFileSync(localPath, `${JSON.stringify(MACHINE_LOCAL_DOCUMENT, null, 2)}\n`);
    return localPath;
  }

  function readLocalSettings(localPath: string): unknown {
    return JSON.parse(readFileSync(localPath, "utf8"));
  }

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }

  /** Point the authored harness.yaml at a value that differs from every declared default. */
  function authorSettings(rootDir: string, settings: string): void {
    writeFileSync(
      path.join(rootDir, "harness", "harness.yaml"),
      `schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n${settings}`,
    );
    git(rootDir, "commit", "-qam", "authored settings");
  }

  const missingSettings = (caught: unknown): boolean => {
    assert.equal((caught as { readonly code?: string }).code, "settings_entity_missing", String(caught));
    const message = (caught as Error).message;
    // The command must be one a principal can actually run; `ha bootstrap` is a Keycloak operation and
    // no repository action by that name exists.
    assert.match(message, /ha settings update/u);
    assert.doesNotMatch(message, /bootstrap the repository/u);
    // A projection rebuild re-derives existing events; it cannot create the entity, so recommending it
    // would point an executor at a command the principal guard never sees.
    assert.doesNotMatch(message, /projection rebuild/u);
    // A missing entity is not a wait-for-the-projection state.
    assert.doesNotMatch(message, /retry/u);
    return true;
  };

  case0 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-missing-"));
    let cell: OpenedCell | undefined;
    try {
      cell = await openLedgerWithoutSettings(rootDir, "settings-entity-missing");
      await assert.rejects(cell.read("repo.settings.read"), missingSettings);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case1 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-locale-"));
    let cell: OpenedCell | undefined;
    try {
      cell = await openLedgerWithoutSettings(
        rootDir,
        "settings-entity-locale",
        "  reviewReturnBudget: 7\n  defaultProfile: baseline\n",
      );
      const receipt = await cell.run(
        { kind: "settings-update", locale: MACHINE_LOCALE, idempotencyKey: "locale-mint" },
        owner,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const read = (await cell.read("repo.settings.read")) as {
        readonly settings: { readonly reviewReturnBudget: number; readonly locale: string };
        readonly revision: number;
      };
      assert.equal(read.settings.reviewReturnBudget, 7, "Settings must be minted from the authored document");
      // Non-default on purpose: the defect this locks out was "the request is silently replaced by the
      // declared default", which a `en-US` assertion cannot distinguish.
      assert.equal(read.settings.locale, MACHINE_LOCALE, "the requested locale must be the one that lands");
      assert.ok(read.revision > 0, "the minted entity carries a write-path revision");
      assert.equal(
        await settingsEventCount(rootDir, "settings-entity-locale"),
        1,
        "exactly one settings_changed event is minted, not one per retry",
      );
      // Idempotence: the same locale update finds the entity and does not mint a second event.
      await cell.run({ kind: "settings-update", locale: "en-US", idempotencyKey: "locale-again" }, owner);
      assert.equal(await settingsEventCount(rootDir, "settings-entity-locale"), 1);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case2 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-local-"));
    let cell: OpenedCell | undefined;
    try {
      // The machine's file exists before the repository is opened, exactly as on a real workstation.
      const localPath = seedMachineLocalSettings(rootDir),
        before = readFileSync(localPath, "utf8");
      cell = await openLedgerWithoutSettings(
        rootDir,
        "settings-entity-local",
        "  reviewReturnBudget: 7\n  defaultProfile: baseline\n",
      );
      const receipt = await cell.run(
        { kind: "settings-update", reviewReturnBudget: 5, idempotencyKey: "mint-keeps-local" },
        owner,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      // Two canonical writes, both intended: the mint from the authored document (7), then the change
      // the caller asked for (5). The local file is the one thing that must see neither.
      assert.equal(
        await settingsEventCount(rootDir, "settings-entity-local"),
        2,
        "the mint and the requested repository change each append one settings_changed event",
      );
      const read = (await cell.read("repo.settings.read")) as {
        readonly settings: { readonly reviewReturnBudget: number };
      };
      assert.equal(read.settings.reviewReturnBudget, 5, "the requested value still lands on top of the mint");
      // The earlier cut derived local preferences from the repository value, so every local field
      // without a repository counterpart fell back to its declared default: zh-CN/9000/45000 became
      // en-US/2000/30000. "Unchanged" is the only acceptable outcome for a mint.
      assert.equal(
        readFileSync(localPath, "utf8"),
        before,
        `the mint must not rewrite ${path.basename(localPath)}; got ${readFileSync(localPath, "utf8")}`,
      );
      assert.deepEqual(readLocalSettings(localPath), MACHINE_LOCAL_DOCUMENT);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case3 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-rejected-"));
    let cell: OpenedCell | undefined;
    try {
      const localPath = seedMachineLocalSettings(rootDir),
        before = readFileSync(localPath, "utf8");
      cell = await openLedgerWithoutSettings(
        rootDir,
        "settings-entity-rejected",
        "  reviewReturnBudget: 7\n  defaultProfile: baseline\n",
      );
      // `ja-JP` is not a declared locale: the request is rejected by the compiler. It is sent by the
      // principal, so the refusal under test is the compile one, not the authority guard.
      const receipt = await cell.run(
        { kind: "settings-update", locale: "ja-JP", idempotencyKey: "rejected-no-side-effects" },
        owner,
      );
      assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
      assert.equal(receipt.code, "invalid_command", JSON.stringify(receipt));
      // Rejection semantics require zero side effects: the earlier cut minted before judging, so this
      // "refused" command appended a settings_changed event and reset the machine's preferences.
      assert.equal(
        await settingsEventCount(rootDir, "settings-entity-rejected"),
        0,
        "a rejected settings update must not append a settings_changed event",
      );
      assert.equal(readFileSync(localPath, "utf8"), before, "a rejected settings update must not touch local settings");
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case4 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-invalid-"));
    let cell: OpenedCell | undefined;
    try {
      cell = await openLedgerWithoutSettings(
        rootDir,
        "settings-entity-invalid",
        "  reviewReturnBudget: not-a-number\n",
      );
      // The authored facet is user input the daemon now reads on the write path; a parse failure there
      // must name the file and the field, not arrive as a codeless service_rejected.
      await assert.rejects(cell.read("repo.settings.read"), missingSettings);
      // `run` answers a rejected command as a receipt, not a throw: the code must still name the file
      // and the offending field instead of collapsing to `service_rejected`.
      const receipt = await cell.run(
        { kind: "settings-update", locale: "en-US", idempotencyKey: "invalid-doc" },
        owner,
      );
      assert.equal(receipt.code, "settings_document_invalid", JSON.stringify(receipt));
      assert.match(String(receipt.rejectionExplanation), /harness\.yaml/u);
      assert.match(String(receipt.rejectionExplanation), /reviewReturnBudget/u);
      assert.equal(
        await settingsEventCount(rootDir, "settings-entity-invalid"),
        0,
        "an unreadable authored document must not mint anything",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case5 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-existing-"));
    let cell: OpenedCell | undefined;
    try {
      cell = await openLedgerWithoutSettings(rootDir, "settings-entity-existing");
      // Mint through the one entry, then diverge the authored file: an accepted entity outranks a
      // local edit, exactly as a stale vertical.json cannot un-declare accepted Kinds.
      assert.equal(
        (await cell.run({ kind: "settings-update", reviewReturnBudget: 4, idempotencyKey: "mint-4" }, owner)).outcome,
        "applied",
      );
      writeFileSync(
        path.join(rootDir, "harness", "harness.yaml"),
        readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8").replace(
          /reviewReturnBudget: 4/u,
          "reviewReturnBudget: 99",
        ),
      );
      assert.equal((await cell.run({ kind: "projection-rebuild" }, owner)).outcome, "applied");
      const read = (await cell.read("repo.settings.read")) as {
        readonly settings: { readonly reviewReturnBudget: number };
      };
      assert.equal(read.settings.reviewReturnBudget, 4, "the accepted entity wins over an uncommitted authored edit");
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case6 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-settings-entity-rebuild-agent-"));
    let cell: OpenedCell | undefined;
    try {
      cell = await openLedgerWithoutSettings(rootDir, "settings-entity-rebuild-agent", "  reviewReturnBudget: 5\n");
      // The same agent is refused by the command that owns Settings writes...
      const refused = await cell.run(
        { kind: "settings-update", reviewReturnBudget: 3, idempotencyKey: "agent-mint" },
        agent,
      );
      assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
      assert.equal(refused.code, "settings_write_requires_principal", JSON.stringify(refused));
      // ...so the rebuild it can run must not become the way around that refusal. `projection-rebuild`
      // is a `repo-write`/`contributor` action; minting there let an agent write repository Settings
      // without the principal guard ever being asked, and the receipt did not disclose the write.
      const rebuilt = await cell.run({ kind: "projection-rebuild" }, agent);
      assert.equal(rebuilt.outcome, "applied", JSON.stringify(rebuilt));
      assert.equal(
        await settingsEventCount(rootDir, "settings-entity-rebuild-agent"),
        0,
        "an agent-driven projection rebuild must not append a settings_changed event",
      );
      assert.doesNotMatch(
        String(rebuilt.effects ?? []),
        /settings-event/u,
        "the rebuild receipt must not claim a settings write it did not make",
      );
      await assert.rejects(cell.read("repo.settings.read"), missingSettings);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case7 = async () => {
    // The distinction the negative test above must not erase: `projection-rebuild` has no authority to
    // create Settings, but `ha init` does, and init legitimately runs as the owner's agent executor.
    // Treating "mint" as "always principal-only" turned every fresh `ha init` into a
    // settings_write_requires_principal failure (caught by repo-bootstrap-owner-person in CI).
    const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-settings-entity-init-agent-"))),
      repoId = workspaceId("settings-entity-init-agent"),
      stateRoot = path.join(rootDir, "writer-epochs"),
      authority = openPersistentWriterEpoch({ stateRoot, holderId: "settings-entity-init-agent" }),
      lease = authority.acquire(repoId);
    let cell: OpenedCell | undefined;
    try {
      const bootstrapping = withPolicyGroup(
        {
          actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "owner-agent" } },
          source: "local" as const,
          authorizationBindingMode: "declared" as const,
        },
        "admin",
      );
      cell = await openFencedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "settings-entity-init-agent",
        bootstrap: {
          ...resolveRepoBootstrap(
            { rootDir, repoId: "settings-entity-init-agent", personId: "person-owner", displayName: "Owner" },
            {
              transportKind: "unix-socket",
              unixSocketOwnerBoundary: {
                ownerUid: process.getuid?.() ?? 0,
                source: "unix-socket-filesystem-owner-boundary",
              },
            } as unknown as DaemonAuthenticationContext,
          ),
          actor: bootstrapping.actor,
          identityAuthorization: bootstrapping.identityAuthorization,
        },
        defaultWriterEpochFence: {
          schema: "harness-writer-epoch-fence/v1",
          stateRoot,
          repoId,
          epoch: lease.epoch,
          holderId: lease.holderId,
        },
      });
      // Init published Settings as part of opening the repository, under repo-bootstrap's authority.
      assert.equal(
        await settingsEventCount(rootDir, "settings-entity-init-agent"),
        1,
        "ha init mints Settings once, as the owner's agent, under repo-bootstrap authorization",
      );
      const read = (await cell.read("repo.settings.read")) as { readonly settings: { readonly settingsId: string } };
      assert.equal(
        read.settings.settingsId,
        "repository",
        "the entity init minted is readable, not a missing-entity error",
      );
      // The same agent still cannot change those settings afterwards: creating a repository and changing
      // its constraints are different authorities.
      const refused = await cell.run(
        { kind: "settings-update", reviewReturnBudget: 3, idempotencyKey: "init-agent-cannot-update" },
        bootstrapping,
      );
      assert.equal(refused.code, "settings_write_requires_principal", JSON.stringify(refused));
    } finally {
      await cell?.close();
      authority.close();
      removeTempRepository(rootDir);
    }
  };
  return { case0, case1, case2, case3, case4, case5, case6, case7 };
}
