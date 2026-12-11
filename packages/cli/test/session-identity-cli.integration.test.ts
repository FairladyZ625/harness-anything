// harness-test-tier: integration
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { ownDaemonFixture } from "./daemon-cleanup.fixture.ts";
import { seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";

const realm = await spawnKeycloak();
after(() => realm.close());
await realm.control({ op: "account", personId: "owner" });
await realm.control({
  op: "permit",
  personId: "owner",
  resource: "fleet-status",
  actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
});

const cli = path.resolve("packages/cli/src/index.ts");
const claudeIdentity = {
  runtime: "claude",
  sessionId: "claude-interactive-session",
  transcriptReachability: "by_session_id",
};

// Read the idle center before the identity journey creates any tasks.
test("CLI fleet status and interactive identity share a daemon", { timeout: 120_000 }, async (context) => {
  const fixture = setup();
  ownDaemonFixture({ ...fixture, daemonId: "default", env: cliEnv(fixture.root, fixture.userRoot, {}) }, context);
  seedSettingsEvent({ rootDir: fixture.root, repoId: "fleet-status" });
  assert.equal(run(fixture, ["daemon", "start", "--service"]).ok, true);
  assert.equal(
    run(fixture, ["daemon", "repo", "register", "--repo-id", "fleet-status", "--root", fixture.root, "--no-link"]).ok,
    true,
  );

  await context.test("daemon fleet status renders the shared overview read through a live daemon", () => {
    const run = (args: readonly string[]) =>
      spawnSync(process.execPath, [cli, "--root", fixture.root, ...args], {
        encoding: "utf8",
        env: cliEnv(fixture.root, fixture.userRoot, { HARNESS_ACTOR: "agent:harness-test" }),
      });
    const human = run(["daemon", "fleet", "status"]);
    assert.equal(human.status, 0, `${human.stderr}\n${human.stdout}`);
    assert.match(human.stdout, /fleet overview repo=fleet-status mode=local/u);
    assert.match(human.stdout, /node center role=center/u);
    assert.match(human.stdout, /online running \(center daemon process\)/u);
    assert.match(human.stdout, /doing no task leases/u);
    assert.match(human.stdout, /links 0/u);

    const jsonRun = run(["daemon", "fleet", "status", "--json"]);
    assert.equal(jsonRun.status, 0, `${jsonRun.stderr}\n${jsonRun.stdout}`);
    const overview = JSON.parse(jsonRun.stdout) as {
      schema: string;
      ok: boolean;
      nodes: readonly { nodeId: string; role: string }[];
      links: unknown[];
    };
    assert.equal(overview.schema, "daemon.fleet-overview/v1");
    assert.equal(overview.ok, true);
    assert.deepEqual(
      overview.nodes.map((node) => `${node.nodeId}:${node.role}`),
      ["center:center"],
    );
    assert.deepEqual(overview.links, []);

    const bogus = run(["daemon", "fleet", "bogus", "--json"]);
    assert.equal(bogus.status, 2);
    assert.match(String(JSON.parse(bogus.stdout).nextAction), /daemon fleet status/u);
  });

  await context.test("interactive CLI Task, Fact, and Decision writes carry resolver-owned session identity", () => {
    const claude = {
      CLAUDE_CODE_SESSION_ID: claudeIdentity.sessionId,
      CLAUDE_CODE_HOST_SESSION_ID: "local-must-not-be-forwarded",
    };
    assert.equal(
      run(
        fixture,
        ["task", "create", "--id", "task-interactive-session", "--admin", "--title", "Interactive Session"],
        claude,
      ).outcome,
      "applied",
    );
    const fact = run(
      fixture,
      [
        "fact",
        "record",
        "task-interactive-session",
        "--text",
        "Interactive writes retain session identity.",
        "--source",
        "cli-e2e",
        "--confidence",
        "high",
      ],
      claude,
    );
    const proposal = JSON.stringify({
      title: "Interactive session",
      question: "Should interactive writes retain session identity?",
      riskTier: "medium",
      urgency: "medium",
      vertical: "software/coding",
      preset: "standard-task",
      decisionClass: "ordinary",
      appliesTo: { modules: ["daemon"], productLines: [] },
      chosen: [{ id: "CH1", text: "Retain it" }],
      rejected: [
        {
          id: "RJ1",
          text: "Discard it",
          whyNot: "The association cannot be recovered later",
        },
      ],
      claims: [],
      fulfillments: [],
    });
    const proposed = run(
        fixture,
        [
          "decision",
          "propose",
          "--json-input",
          "@-",
          "--body",
          "# Session identity\n\n## 背景\n\nWrites need attribution.\n\n## 权衡\n\nCompare retaining and discarding identity.\n\n## 结论\n\nRetain session identity.\n",
        ],
        claude,
        proposal,
      ),
      proposedEvidence = evidence(proposed),
      decisionId = String(proposedEvidence.decisionId);

    const task = evidence(run(fixture, ["task", "show", "task-interactive-session"])).task as {
      createdBy: unknown;
      provenance: unknown[];
    };
    const shownFact = evidence(run(fixture, ["fact", "show", "--id", String(fact.factId)])).fact as {
      provenance: unknown[];
    };
    const decision = evidence(run(fixture, ["decision", "show", decisionId])).decision as { provenance: unknown[] };
    for (const provenance of [task.provenance, shownFact.provenance, decision.provenance])
      assert.deepEqual(identity(provenance), claudeIdentity);
    assert.deepEqual(task.createdBy, {
      principal: { personId: "owner" },
      executor: { kind: "agent", id: "claude-session:claude-interactive-session" },
    });
    published(fixture, proposed);
    const decisionDocument = readFileSync(path.join(fixture.root, "harness", String(proposed.path)), "utf8");
    assert.match(decisionDocument, new RegExp(claudeIdentity.sessionId, "u"));
    assert.doesNotMatch(decisionDocument, /local-must-not-be-forwarded/u);

    assert.equal(
      run(fixture, ["task", "create", "--id", "task-interactive-codex", "--admin", "--title", "Interactive Codex"], {
        CODEX_THREAD_ID: "codex-interactive-thread",
      }).outcome,
      "applied",
    );
    const codexTask = evidence(run(fixture, ["task", "show", "task-interactive-codex"])).task as {
      createdBy: unknown;
      provenance: unknown[];
    };
    assert.deepEqual(identity(codexTask.provenance), {
      runtime: "codex",
      sessionId: "codex-interactive-thread",
      transcriptReachability: "by_session_id",
    });
    assert.deepEqual(codexTask.createdBy, {
      principal: { personId: "owner" },
      executor: { kind: "agent", id: "codex-session:codex-interactive-thread" },
    });

    assert.equal(
      run(fixture, ["task", "create", "--id", "task-session-unavailable", "--admin", "--title", "No Session"], {
        CLAUDE_CODE_HOST_SESSION_ID: "local-is-not-a-session",
      }).outcome,
      "applied",
    );
    const unavailable = evidence(run(fixture, ["task", "show", "task-session-unavailable"])).task as {
      provenance: unknown[];
    };
    assert.deepEqual(identity(unavailable.provenance), {
      runtime: "unavailable",
      sessionId: null,
      transcriptReachability: "unavailable",
    });

    assert.equal(
      run(fixture, ["task", "create", "--id", "task-session-conflict", "--admin", "--title", "Session Conflict"], {
        CODEX_THREAD_ID: "codex-thread-a",
        CODEX_SESSION_ID: "codex-thread-b",
      }).outcome,
      "applied",
    );
    const conflicted = evidence(run(fixture, ["task", "show", "task-session-conflict"])).task as {
      createdBy: unknown;
    };
    assert.deepEqual(conflicted.createdBy, { principal: { personId: "owner" }, executor: null });
    run(fixture, ["task", "create", "--id", "task-mixed-conflict", "--admin", "--title", "Mixed Conflict"], {
      CLAUDE_CODE_SESSION_ID: "claude-session",
      CODEX_THREAD_ID: "codex-thread-a",
      CODEX_SESSION_ID: "codex-thread-b",
    });
    const mixed = evidence(run(fixture, ["task", "show", "task-mixed-conflict"])).task as {
      createdBy: unknown;
    };
    assert.deepEqual(mixed.createdBy, { principal: { personId: "owner" }, executor: null });
  });
});

function setup(): { parent: string; root: string; userRoot: string } {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-interactive-session-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, "README.md"), "# Fixture\n");
  writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n");

  git(root, "init", "--quiet");
  git(root, "config", "user.name", "Session Identity Test");
  git(root, "config", "user.email", "session-identity@example.test");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "fixture");
  realm.bind(userRoot);
  signInAt(userRoot, "owner");
  return { parent, root, userRoot };
}
function run(
  fixture: { root: string; userRoot: string },
  args: readonly string[],
  session: Readonly<Record<string, string>> = {},
  input?: string,
): Record<string, unknown> {
  const result = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", ...args], {
    encoding: "utf8",
    env: cliEnv(fixture.root, fixture.userRoot, session),
    ...(input === undefined ? {} : { input }),
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}
// Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
function published(fixture: { root: string; userRoot: string }, receipt: Record<string, unknown>) {
  const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"];
  return run(fixture, ["receipt", "show", String(receipt.opId), ...wait]);
}
function cliEnv(root: string, userRoot: string, session: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const {
    HARNESS_ACTOR: _actor,
    HARNESS_DAEMON_ENDPOINT: _endpoint,
    HARNESS_DAEMON_REPO_ID: _repoId,
    HARNESS_DAEMON_ID: _daemonId,
    CLAUDE_CODE_SESSION_ID: _claude,
    CLAUDE_CODE_HOST_SESSION_ID: _host,
    CODEX_THREAD_ID: _thread,
    CODEX_SESSION_ID: _codex,
    ...base
  } = process.env;
  return {
    ...base,
    HOME: path.join(root, ".home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    HARNESS_DAEMON_USER_ROOT: userRoot,
    ...session,
  };
}
function evidence(receipt: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
}
function identity(provenance: unknown[]): Record<string, unknown> {
  assert.equal(provenance.length, 1);
  const { boundAt: _boundAt, ...value } = provenance[0] as Record<string, unknown>;
  return value;
}
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
  }).trim();
}
