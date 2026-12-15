// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  daemonRegistryPaths,
  daemonRegistrySchema,
  normalizeRemoteEndpoint,
  readDaemonRegistry,
  registerDaemonConnection,
  removeDaemonConnection,
  disableDaemonRepo,
  unbindDaemonRepo,
  updateDaemonConnection,
  updateDaemonRepo,
} from "@harness-anything/kernel/daemon-registry";
import { registerDaemonRepo } from "../../src/index.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { createWriterEpochCases } from "./daemon-registry.writer-epoch.cases.ts";
import { createAgentRuntimeCases } from "./daemon-registry.agent-runtime.cases.ts";
import { createGenerationThreeOpenGuardCases } from "./daemon-registry.open-guard.cases.ts";
import { createLedgerBackupCases } from "./daemon-registry.ledger-backup.cases.ts";

const localConnection = { id: "local", kind: "local", displayName: "This device", state: "enabled" } as const;

test("daemon registry reads missing registry as an empty v2 registry with the implicit local connection", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    assert.deepEqual(readDaemonRegistry({ userRoot }), {
      schema: daemonRegistrySchema,
      connections: [localConnection],
      repos: [],
      invalidRepos: [],
    });
  });
});

test("daemon registry register realpaths canonical roots and writes registry-only when links are disabled", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const canonicalRoot = createHarnessRepo(path.join(root, "real-project"));
    const aliasRoot = path.join(root, "alias-project");
    symlinkSync(canonicalRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");

    const result = registerDaemonRepo({
      userRoot,
      canonicalRoot: aliasRoot,
      repoId: "brain",
      displayName: "Brain",
      createConvenienceLinks: false,
      now: () => new Date("2026-07-07T00:00:00.000Z"),
    });

    assert.equal(result.changed, true);
    assert.equal(result.repo.repoId, "brain");
    assert.equal(result.repo.canonicalRoot, canonicalRoot);
    assert.equal(result.repo.authoredBranch, "ledger-main");
    assert.equal(result.repo.mode, "local");
    assert.equal(result.repo.connectionId, "local");
    assert.equal(result.repo.state, "enabled");
    assert.equal(result.repo.registeredAt, "2026-07-07T00:00:00.000Z");
    assert.equal(existsSync(daemonRegistryPaths({ userRoot }).registryPath), true);
    assert.equal(existsSync(daemonRegistryPaths({ userRoot }).reposRoot), false);
  });
});

test("daemon registry persists explicit workspace modes and rejects rows that omit their v2 mode", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness"),
      canonicalRoot = createHarnessRepo(path.join(root, "project"));
    const center = registerDaemonRepo({
      userRoot,
      canonicalRoot,
      repoId: "center",
      mode: "remote-center",
      createConvenienceLinks: false,
    });
    assert.equal(center.repo.mode, "remote-center");
    assert.equal(readDaemonRegistry({ userRoot }).repos[0]?.mode, "remote-center");
    const registryPath = daemonRegistryPaths({ userRoot }).registryPath,
      persisted = JSON.parse(readFileSync(registryPath, "utf8")) as { repos: Record<string, unknown>[] };
    delete persisted.repos[0]!.mode;
    writeFileSync(registryPath, `${JSON.stringify(persisted)}\n`, "utf8");
    assert.equal(readDaemonRegistry({ userRoot }).repos.length, 0);
    assert.match(readDaemonRegistry({ userRoot }).invalidRepos[0]?.error ?? "", /missing or invalid mode/u);
    assert.throws(
      () =>
        registerDaemonRepo({
          userRoot,
          canonicalRoot,
          repoId: "center",
          mode: "invalid" as never,
          createConvenienceLinks: false,
        }),
      /mode must be one of/u,
    );
  });
});

test("daemon registry reflects a registry rewrite within the same mtime tick", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness"),
      registryPath = daemonRegistryPaths({ userRoot }).registryPath,
      // A coarse filesystem clock leaves the mtime unchanged for a rewrite within the same tick.
      tick = 1_756_000_000;
    registerDaemonRepo({
      userRoot,
      canonicalRoot: createHarnessRepo(path.join(root, "project")),
      repoId: "first",
      createConvenienceLinks: false,
    });
    utimesSync(registryPath, tick, tick);
    assert.deepEqual(
      readDaemonRegistry({ userRoot }).repos.map(({ repoId }) => repoId),
      ["first"],
    );
    const persisted = JSON.parse(readFileSync(registryPath, "utf8")) as { repos: Record<string, unknown>[] };
    persisted.repos[0]!.repoId = "other";
    writeFileSync(registryPath, `${JSON.stringify(persisted)}\n`, "utf8");
    utimesSync(registryPath, tick, tick);
    assert.deepEqual(
      readDaemonRegistry({ userRoot }).repos.map(({ repoId }) => repoId),
      ["other"],
    );
  });
});

test("daemon registry upgrades v1 repos and invalid rows to v2 exactly once", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness"),
      registryPath = path.join(userRoot, "registry.json"),
      registeredAt = "2026-07-07T00:00:00.000Z",
      legacyRoot = path.join(root, "legacy"),
      brokenRoot = path.join(root, "broken");
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(
      registryPath,
      `${JSON.stringify({
        schema: "harness-daemon-registry/v1",
        repos: [
          {
            repoId: "legacy",
            canonicalRoot: legacyRoot,
            displayName: "Legacy",
            authoredBranch: "main",
            state: "enabled",
            registeredAt,
          },
          {
            repoId: "broken",
            canonicalRoot: brokenRoot,
            authoredBranch: "main",
            state: "disabled",
            registeredAt,
          },
        ],
      })}\n`,
      "utf8",
    );

    const upgraded = readDaemonRegistry({ userRoot });

    assert.deepEqual(upgraded.connections, [localConnection]);
    assert.deepEqual(upgraded.repos, [
      {
        repoId: "legacy",
        canonicalRoot: legacyRoot,
        displayName: "Legacy",
        authoredBranch: "main",
        mode: "local",
        connectionId: "local",
        state: "enabled",
        registeredAt,
      },
    ]);
    assert.equal(upgraded.invalidRepos.length, 1);
    assert.deepEqual(upgraded.invalidRepos[0]?.raw, {
      repoId: "broken",
      canonicalRoot: brokenRoot,
      authoredBranch: "main",
      mode: "local",
      connectionId: "local",
      state: "disabled",
      registeredAt,
    });
    const persisted = JSON.parse(readFileSync(registryPath, "utf8")) as {
      schema: string;
      connections: unknown[];
      repos: Record<string, unknown>[];
    };
    assert.equal(persisted.schema, daemonRegistrySchema);
    assert.deepEqual(persisted.connections, [localConnection]);
    assert.equal(
      persisted.repos.every((repo) => repo.mode === "local" && repo.connectionId === "local"),
      true,
    );

    const oldTime = new Date("2000-01-01T00:00:00.000Z");
    utimesSync(registryPath, oldTime, oldTime);
    const beforeSecondRead = statSync(registryPath).mtimeMs;
    assert.deepEqual(readDaemonRegistry({ userRoot }), upgraded);
    assert.equal(statSync(registryPath).mtimeMs, beforeSecondRead);
  });
});

test("daemon registry leaves the v1 file intact when its atomic upgrade cannot write the temp file", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness"),
      registryPath = path.join(userRoot, "registry.json"),
      timestamp = 1_788_000_000_000,
      tempPath = `${registryPath}.${process.pid}.${timestamp}.tmp`,
      originalNow = Date.now,
      original = `${JSON.stringify({ schema: "harness-daemon-registry/v1", repos: [] })}\n`;
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(registryPath, original, "utf8");
    mkdirSync(tempPath);
    Date.now = () => timestamp;
    try {
      assert.throws(() => readDaemonRegistry({ userRoot }));
      assert.equal(readFileSync(registryPath, "utf8"), original);
    } finally {
      Date.now = originalNow;
    }
  });
});

test("daemon registry stores remote-proxy repos without a workspace and manages endpoint connections", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness"),
      endpoint = process.platform === "win32" ? "\\\\.\\pipe\\ha-remote-test" : path.join(root, "remote.sock"),
      added = registerDaemonConnection({
        userRoot,
        id: "server",
        displayName: "Server",
        endpoint,
      });
    assert.deepEqual(added.connection, {
      id: "server",
      kind: "remote-endpoint",
      displayName: "Server",
      endpoint,
      state: "enabled",
    });
    const registered = registerDaemonRepo({
      userRoot,
      repoId: "remote-repo",
      displayName: "Remote Repo",
      mode: "remote-proxy",
      connectionId: "server",
      createConvenienceLinks: false,
      now: () => new Date("2026-09-02T00:00:00.000Z"),
    });
    assert.deepEqual(registered.repo, {
      repoId: "remote-repo",
      canonicalRoot: null,
      displayName: "Remote Repo",
      authoredBranch: null,
      mode: "remote-proxy",
      connectionId: "server",
      state: "enabled",
      registeredAt: "2026-09-02T00:00:00.000Z",
    });
    assert.equal(existsSync(daemonRegistryPaths({ userRoot }).reposRoot), false);
    assert.throws(() => removeDaemonConnection("server", { userRoot }), /still has enabled repositories/u);
    const renamed = updateDaemonRepo({ userRoot, repoId: "remote-repo", displayName: "Renamed" });
    assert.equal(renamed.repo.displayName, "Renamed");
    const rerouted = updateDaemonRepo({
      userRoot,
      repoId: "remote-repo",
      endpoint: "tcp://127.0.0.1:9911",
    });
    assert.notEqual(rerouted.repo.connectionId, "server");
    assert.equal(removeDaemonConnection("server", { userRoot }).connection.state, "disabled");
    assert.equal(updateDaemonConnection({ userRoot, id: "server", state: "enabled" }).connection.state, "enabled");
    unbindDaemonRepo("remote-repo", { userRoot, createConvenienceLinks: false });
    assert.equal(removeDaemonConnection(rerouted.repo.connectionId, { userRoot }).connection.state, "disabled");
  });
});

test("daemon registry implicitly reuses endpoint connections and validates TCP and named-pipe endpoints", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness"),
      first = registerDaemonRepo({
        userRoot,
        repoId: "remote-one",
        mode: "remote-proxy",
        endpoint: "tcp://127.0.0.1:9911",
        createConvenienceLinks: false,
      }),
      second = registerDaemonRepo({
        userRoot,
        repoId: "remote-two",
        mode: "remote-proxy",
        endpoint: "tcp://127.0.0.1:9911/",
        createConvenienceLinks: false,
      });
    assert.equal(first.repo.connectionId, second.repo.connectionId);
    assert.equal(readDaemonRegistry({ userRoot }).connections.length, 2);
    assert.equal(normalizeRemoteEndpoint("tcp://[::1]:9911"), "tcp://[::1]:9911");
    assert.equal(normalizeRemoteEndpoint("\\\\.\\pipe\\ha-remote"), "\\\\.\\pipe\\ha-remote");
    assert.throws(() => normalizeRemoteEndpoint("relative.sock"), /absolute socket path/u);
    assert.throws(() => normalizeRemoteEndpoint("tcp://127.0.0.1"), /absolute socket path/u);
  });
});

test("daemon registry keeps the manifest authoritative when Windows convenience links are unavailable", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const canonicalRoot = createHarnessRepo(path.join(root, "project"));
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(path.join(userRoot, "repos"), "not a directory\n", "utf8");

    const result = registerDaemonRepo({
      userRoot,
      canonicalRoot,
      repoId: "canonical",
      platform: "win32",
      now: () => new Date("2026-07-07T00:00:00.000Z"),
    });

    assert.equal(result.changed, true);
    assert.match(result.warnings.join("\n"), /could not create repo convenience link/u);
    assert.equal(readDaemonRegistry({ userRoot }).repos[0]?.canonicalRoot, canonicalRoot);
    assert.equal(lstatSync(path.join(userRoot, "repos")).isFile(), true);
  });
});

test("daemon registry generated repoIds stay stable and get hash suffixes on basename conflicts", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const firstRoot = createHarnessRepo(path.join(root, "left", "project"));
    const secondRoot = createHarnessRepo(path.join(root, "right", "project"));

    const first = registerDaemonRepo({ userRoot, canonicalRoot: firstRoot, createConvenienceLinks: false });
    const second = registerDaemonRepo({ userRoot, canonicalRoot: secondRoot, createConvenienceLinks: false });

    assert.equal(first.repo.repoId, "project");
    assert.match(second.repo.repoId, /^project-[a-f0-9]{8}$/u);
    assert.deepEqual(
      readDaemonRegistry({ userRoot }).repos.map((repo) => repo.repoId),
      ["project", second.repo.repoId].sort(),
    );
  });
});

test("daemon registry rejects explicit repoId and canonical root conflicts", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const firstRoot = createHarnessRepo(path.join(root, "first"));
    const secondRoot = createHarnessRepo(path.join(root, "second"));

    registerDaemonRepo({ userRoot, canonicalRoot: firstRoot, repoId: "brain", createConvenienceLinks: false });

    assert.throws(
      () => registerDaemonRepo({ userRoot, canonicalRoot: secondRoot, repoId: "brain", createConvenienceLinks: false }),
      /repoId "brain" is already registered/u,
    );
    assert.throws(
      () => registerDaemonRepo({ userRoot, canonicalRoot: firstRoot, repoId: "other", createConvenienceLinks: false }),
      /already registered as repoId "brain"/u,
    );
    assert.throws(
      () => registerDaemonRepo({ userRoot, canonicalRoot: secondRoot, repoId: "Brain", createConvenienceLinks: false }),
      /repoId must use lowercase/u,
    );
  });
});

test("daemon registry explicitly disables a repo without deleting registry history", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const canonicalRoot = createHarnessRepo(path.join(root, "project"));

    registerDaemonRepo({ userRoot, canonicalRoot, repoId: "canonical", createConvenienceLinks: false });
    const result = disableDaemonRepo("canonical", { userRoot, createConvenienceLinks: false });

    assert.equal(result.changed, true);
    assert.equal(result.repo.state, "disabled");
    assert.deepEqual(
      readDaemonRegistry({ userRoot }).repos.map((repo) => [repo.repoId, repo.state]),
      [["canonical", "disabled"]],
    );
  });
});

test("daemon registry unbind removes a repo in one operation and permits rebinding", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const canonicalRoot = createHarnessRepo(path.join(root, "project"));

    registerDaemonRepo({ userRoot, canonicalRoot, repoId: "canonical", createConvenienceLinks: false });
    const result = unbindDaemonRepo("canonical", { userRoot, createConvenienceLinks: false });

    assert.equal(result.changed, true);
    assert.equal(result.repo.state, "enabled");
    assert.deepEqual(readDaemonRegistry({ userRoot }).repos, []);

    const rebound = registerDaemonRepo({
      userRoot,
      canonicalRoot,
      repoId: "canonical",
      createConvenienceLinks: false,
    });
    assert.equal(rebound.repo.state, "enabled");
  });
});

test("daemon registry unbind removes an invalid repo in one operation", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(
      path.join(userRoot, "registry.json"),
      `${JSON.stringify({
        schema: daemonRegistrySchema,
        connections: [localConnection],
        repos: [
          {
            repoId: "invalid",
            canonicalRoot: path.join(root, "missing"),
            displayName: "invalid",
            authoredBranch: "main",
            mode: "local",
            connectionId: "missing-connection",
            state: "enabled",
            registeredAt: "2026-09-04T00:00:00.000Z",
          },
        ],
      })}\n`,
      "utf8",
    );

    const result = unbindDaemonRepo("invalid", { userRoot, createConvenienceLinks: false });

    assert.equal(result.changed, true);
    assert.deepEqual(readDaemonRegistry({ userRoot }).invalidRepos, []);
  });
});

test("daemon registry rebinds an unbound repoId to a new canonical root", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    const firstRoot = createHarnessRepo(path.join(root, "before-move"));
    const secondRoot = createHarnessRepo(path.join(root, "after-move"));

    registerDaemonRepo({ userRoot, canonicalRoot: firstRoot, repoId: "land", createConvenienceLinks: false });
    assert.throws(
      () => registerDaemonRepo({ userRoot, canonicalRoot: secondRoot, repoId: "land", createConvenienceLinks: false }),
      /already registered for/u,
    );

    unbindDaemonRepo("land", { userRoot, createConvenienceLinks: false });
    const rebound = registerDaemonRepo({
      userRoot,
      canonicalRoot: secondRoot,
      repoId: "land",
      createConvenienceLinks: false,
    });

    assert.equal(rebound.repo.canonicalRoot, secondRoot);
    assert.equal(rebound.repo.state, "enabled");
    assert.deepEqual(
      readDaemonRegistry({ userRoot }).repos.map((repo) => [repo.repoId, repo.canonicalRoot, repo.state]),
      [["land", secondRoot, "enabled"]],
    );
  });
});

test("daemon registry fails closed for malformed registries and uninitialized roots", () => {
  withTempDir((root) => {
    const userRoot = path.join(root, "user-harness");
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(path.join(userRoot, "registry.json"), '{"schema":"wrong","repos":[]}\n', "utf8");

    assert.throws(() => readDaemonRegistry({ userRoot }), /invalid daemon registry/u);
  });
  withTempDir((root) => {
    assert.throws(
      () =>
        registerDaemonRepo({
          userRoot: path.join(root, "user-harness"),
          canonicalRoot: path.join(root, "not-harness"),
          createConvenienceLinks: false,
        }),
      /canonicalRoot must be an initialized harness repository/u,
    );
  });
});

function withTempDir<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(path.join(tmpdir(), "ha-daemon-registry-"));
  try {
    return fn(root);
  } finally {
    removeTempRepository(root);
  }
}

function createHarnessRepo(rootDir: string): string {
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  writeFileSync(path.join(rootDir, "harness", "harness.yaml"), "schema: harness-anything/v1\n", "utf8");
  execFileSync("git", ["-C", rootDir, "init", "-q", "-b", "ledger-main"]);
  execFileSync("git", ["-C", rootDir, "config", "user.name", "Registry Test"]);
  execFileSync("git", ["-C", rootDir, "config", "user.email", "registry@example.invalid"]);
  execFileSync("git", ["-C", rootDir, "add", "harness/harness.yaml"]);
  execFileSync("git", ["-C", rootDir, "commit", "-qm", "init"]);
  return realpathSync.native(path.resolve(rootDir));
}

// --- Wave 15 consolidated suites ---
describe("writer-epoch", () => {
  const cases = createWriterEpochCases();
  test("follower publication leaves canonical append writable and both lanes fence stale owners", cases.case0);
  test("temporary repository cleanup releases cached writer epoch descriptors by state root", cases.case1);
  test(
    "SQLite writer epochs preserve continuityFloorEpoch across pre-upgrade and same-center restarts and advance it on retire, switchover, or higher ledger epoch",
    cases.case2,
  );
  test(
    "SQLite mixed-version N <-> N-1 boundaries (higher observed epoch or retire -> acquire) cannot leak pre-boundary epochs after upgrading back to N",
    cases.case3,
  );
});

describe("agent-runtime", () => {
  const cases = createAgentRuntimeCases();
  test("legacy runtime session bindings are rebuilt in resumable batches only once", cases.case0);
  test("runtime events use the canonical envelope, head, store, and the shared projection transaction", cases.case1);
  test(
    "historical reviewer dispatch is indexed under its reviewer-qualified key without changing identity",
    cases.case2,
  );
  test("historical idempotencyKey dispatch is readable by the unified dispatch key", cases.case3);
  test(
    "projection reopen and rebuild preserve accepted session observations without growing the canonical log",
    cases.case4,
  );
  test("dispatch requested and outcome unknown round-trip without retry or session fabrication", cases.case5);
  test("session outcome and exit round-trip while exited remains terminal", cases.case6);
  test("session start projects a pre-launch task binding and provider binding enriches it", cases.case7);
  test(
    "runtime schema rejects credential, transcript body, tool/cost stream, and non-reference transcript data",
    cases.case8,
  );
  test("runtime schema replays the historical fallback state while rejecting unknown attempt fields", cases.case9);
  test("runtime dispatch history accepts only the historical idempotencyKey spelling", cases.case10);
  test("runtime dispatch history supports keyed reads and done-driven startedAt pages", cases.case11);
  test("latest dispatch uses occurredAt when a newer event omits startedAt on the same task", cases.case12);
  test(
    "runtime dispatch member page returns an executor's newest dispatches with full-history ingredients",
    cases.case13,
  );
  describe("dispatch-lifecycle-projection", () => {
    test("the lifecycle read model folds accepted runtime events and equals every rebuild path", cases.case14);
    test("a v7 lifecycle cache refolds owner abandonment without claiming a physical stop", cases.case15);
    test("active pages are bounded and point reads cap their key count", cases.case16);
    test("accepted fallback schedule and exhaustion survive reopen and cold rebuild without a spool", cases.case17);
    test(
      "terminal task events and execution retirements close historical groups via bounded task index and v5 upgrade refold",
      cases.case18,
    );
  });
});

describe("generation-three-open-guard", () => {
  const cases = createGenerationThreeOpenGuardCases();
  test("activation preflight honors the ledger connection policy during a concurrent exclusive lock", cases.case0);
  test("canonical attach rejects a zero-byte main file before SQLite discards its recoverable WAL", cases.case1);
  test("canonical attach rejects a 4096-byte database without ledger metadata", cases.case2);
  test(
    "canonical writable attach rejects revision zero when the persisted projection proves accepted history",
    cases.case3,
  );
  test(
    "a projection cache from a future daemon build is refused as a schema mismatch, not a lagging ledger",
    cases.case4,
  );
  test("a projection cache from an older daemon build that proves lost history still blocks the attach", cases.case5);
  test("a projection cache from an older daemon build at the ledger head does not block the attach", cases.case6);
  test("a same-revision cache scanned from another history does not block the attach or its rebuild", cases.case7);
  test("canonical attach surfaces unreadable projection metadata instead of accepting an unproven head", cases.case8);
  test("canonical read-only ledger probes do not depend on projection readability", cases.case9);
  test("canonical attach does not recreate a missing ledger covered by its activation certificate", cases.case10);
  test("empty activation refuses to recreate a missing ledger while its projection remains", cases.case11);
  for (const entry of cases.loop0) {
    test(entry.title, entry.fn);
  }
  test("a projection cache that already scanned accepted history still blocks empty initialisation", cases.case12);
  describe("generation-three-activation", () => {
    for (const entry of cases.loop1) {
      test(entry.title, entry.fn);
    }
  });
  describe("native-generation-init", () => {
    test("a truly empty repository is born on generation 3 and accepts its first write there", cases.case13);
    test("an existing generation 1 ledger is not mistaken for an empty repository", cases.case14);
    for (const entry of cases.loop2) {
      test(entry.title, entry.fn);
    }
  });
  describe("legacy-entity-declaration-follower", () => {
    test(
      "an offline generation-1 conversion holding a pre-manifest entity declaration still certifies its Git follower",
      cases.case15,
    );
  });
  describe("legacy-shape-agent-declaration-window", () => {
    test("replaying a pre-runtimes agent declaration degrades that row instead of failing the rebuild", cases.case16);
    test("reinstalling the legacy agent with the current shape restores its projection row", cases.case17);
  });
});

describe("ledger-backup", () => {
  const cases = createLedgerBackupCases();
  test("backup, verification, restore and drill digest files above the whole-file read limit", cases.case0);
  test("failed capture and manifest publication remove only the new backup and retain the original error", cases.case1);
  test("generation-aware backup refuses legacy generation without SQLite and validates generation 3", cases.case2);
  test("backup includes tracked files, untracked drafts and Git metadata on every platform", cases.case3);
  test("backup records symbolic links by target and never follows them", cases.meta0, cases.case4);
  test("VACUUM backup survives source deletion and rejects wrong generation metadata", cases.case5);
  test("backup and restore reject missing or wrong-sized accepted content in generation three", cases.case6);
  test("capture boundary freezes SQLite and authored bytes before validation", cases.case7);
  test("restore drill rolls shadows by retention, preserves unrelated directories and reports removals", cases.case8);
  test("backup skips entries that vanish after enumeration instead of failing", cases.case9);
  test(
    "same-volume backup, restore, and drill hard-link immutable CAS objects, isolate SQLite, and fall back on EXDEV",
    cases.case10,
  );
  describe("ledger-backup-stage", () => {
    test("a staged capture copies only changed sources and yields the same payload as a single pass", cases.case11);
    test("a stage is bound to its own backup directory", cases.case12);
  });
  describe("ledger-maintenance", () => {
    test("ledger maintenance pins automatic housekeeping out of the write path", cases.case13);
    test("ledger maintenance selects the geometric strategy on Git 2.52 and later", cases.case14);
    test("ledger maintenance degrades audibly below the geometric floor and leaves the strategy unset", cases.case15);
    test("ledger maintenance is idempotent and rewrites nothing on a second call", cases.case16);
    test("ledger maintenance config outranks a global gc.autoDetach opt-out", cases.case17);
    test("ledger maintenance keeps Git's full stat model under a global checkStat=minimal opt-out", cases.case18);
    test("ledger maintenance keeps blobs byte-identical under a global core.autocrlf=true", cases.case19);
    test("ledger commit guard refuses a manual commit and points at ha doc sync --submit", cases.case20);
    test("ledger commit guard lets a daemon-marked commit through", cases.case21);
    test("ledger commit guard preserves a foreign hook as pre-commit.local and reinstall is idempotent", cases.case22);
    test("ledger commit guard stays out of a ledger that shares the project's repository", cases.case23);
  });
});
