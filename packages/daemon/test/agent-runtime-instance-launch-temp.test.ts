// harness-test-tier: contract
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  openRuntimeInstanceStore,
  type RuntimeInstallationWitness,
} from "../src/daemon-host/agent-runtime-instances.ts";
import { sweepSettledRuntimeTempDirectories } from "../src/daemon-host/runtime-spawn-adoption.ts";
import { codedAs, observed } from "./agent-runtime-instance-environment.fixture.ts";
import { lifecycleReadFor } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const sessionA = "runtime_0123456789abcdef01234567",
  sessionB = "runtime_89abcdef0123456789abcdef",
  sessionC = "runtime_abababababababababababab",
  sessionD = "runtime_cdcdcdcdcdcdcdcdcdcdcdcd";

function sessionTemp(userRoot: string, instanceId: string, runtimeSessionId: string): string {
  return path.join(userRoot, "runtime-instances", instanceId, "tmp", runtimeSessionId);
}

test("a launch scoped to a runtime session gets its own temp directory under the instance tmp root", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-launch-temp-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-run-temp",
      name: "Codex Run Temp",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-run-temp" },
    });
    const launch = await store.prepareLaunch("codex-run-temp", {
      cwd: "/workspace/repo",
      prompt: "Scoped run",
      runtimeSessionId: sessionA,
    });
    assert.equal(launch.env.TMPDIR, sessionTemp(userRoot, "codex-run-temp", sessionA));
    const stat = statSync(sessionTemp(userRoot, "codex-run-temp", sessionA));
    assert.equal(stat.isDirectory(), true);
    // The instance-wide home, config, and tmp root survive every per-run scope.
    assert.equal(existsSync(path.join(userRoot, "runtime-instances", "codex-run-temp", "home")), true);
    assert.equal(existsSync(path.join(launch.env.CODEX_HOME!, "config.toml")), true);
    const sharedRootLaunch = await store.prepareLaunch("codex-run-temp", {
      cwd: "/workspace/repo",
      prompt: "Shared root",
    });
    assert.equal(sharedRootLaunch.env.TMPDIR, path.join(userRoot, "runtime-instances", "codex-run-temp", "tmp"));
  } finally {
    removeTempRepository(userRoot);
  }
});

test("reclaim removes exactly one session's temp tree and leaves siblings plus instance state", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-reclaim-temp-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-reclaim",
      name: "Codex Reclaim",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-reclaim" },
    });
    for (const session of [sessionA, sessionB]) {
      await store.prepareLaunch("codex-reclaim", {
        cwd: "/workspace/repo",
        prompt: session,
        runtimeSessionId: session,
      });
      const scratch = path.join(sessionTemp(userRoot, "codex-reclaim", session), "fixture-copy");
      mkdirSync(scratch, { recursive: true });
      writeFileSync(path.join(scratch, "payload.txt"), "one-off test fixture");
    }
    store.reclaimRuntimeTempDirectory("codex-reclaim", sessionA);
    assert.equal(existsSync(sessionTemp(userRoot, "codex-reclaim", sessionA)), false);
    assert.equal(existsSync(sessionTemp(userRoot, "codex-reclaim", sessionB)), true);
    assert.equal(existsSync(path.join(userRoot, "runtime-instances", "codex-reclaim", "home")), true);
    // Reclaiming an already-reclaimed session is a no-op, not an error.
    store.reclaimRuntimeTempDirectory("codex-reclaim", sessionA);
    assert.equal(existsSync(sessionTemp(userRoot, "codex-reclaim", sessionA)), false);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("operator-environment instances never mint or reclaim a per-run temp directory", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-operator-temp-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      env: { PATH: "/runtime/tools", HOME: "/operator/home", TMPDIR: "/operator/tmp" },
      subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-operator-temp",
      name: "Codex Operator Temp",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      isolationState: "operator-environment",
      codex: {},
      auth: { mode: "subscription" },
    });
    const launch = await store.prepareLaunch("codex-operator-temp", {
      cwd: "/workspace/repo",
      prompt: "Operator run",
      runtimeSessionId: sessionA,
    });
    assert.equal(launch.env.TMPDIR, "/operator/tmp");
    assert.equal(existsSync(path.join(userRoot, "runtime-instances")), false);
    store.reclaimRuntimeTempDirectory("codex-operator-temp", sessionA);
    assert.equal(existsSync(path.join(userRoot, "runtime-instances")), false);
    // An unknown instance has no state root to reclaim; the call stays a no-op.
    store.reclaimRuntimeTempDirectory("codex-missing", sessionA);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("a session id outside the spawner-minted shape never reaches the temp path join", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-temp-shape-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-temp-shape",
      name: "Codex Temp Shape",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-temp-shape" },
    });
    for (const forged of ["../../elsewhere", "runtime_SHORT", "runtime_zzzzzzzzzzzzzzzzzzzzzzzz"]) {
      await assert.rejects(
        store.prepareLaunch("codex-temp-shape", {
          cwd: "/workspace/repo",
          prompt: "Forged session",
          runtimeSessionId: forged,
        }),
        (error: unknown) => codedAs(error, "invalid_runtime_session_id"),
      );
      // The reclaim path reads session ids back from disk (adopted dispatch streams), so it
      // skips a forged shape instead of throwing or deleting.
      assert.equal(store.reclaimRuntimeTempDirectory("codex-temp-shape", forged), null);
      assert.equal(existsSync(path.join(userRoot, "runtime-instances", "codex-temp-shape", "tmp", forged)), false);
    }
  } finally {
    removeTempRepository(userRoot);
  }
});

test("a reclaim the filesystem refuses returns the failure instead of swallowing it", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-reclaim-refused-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-reclaim-refused",
      name: "Codex Reclaim Refused",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-reclaim-refused" },
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-reclaim-sibling",
      name: "Codex Reclaim Sibling",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-reclaim-sibling" },
    });
    await store.prepareLaunch("codex-reclaim-refused", {
      cwd: "/workspace/repo",
      prompt: sessionA,
      runtimeSessionId: sessionA,
    });
    await store.prepareLaunch("codex-reclaim-sibling", {
      cwd: "/workspace/repo",
      prompt: sessionB,
      runtimeSessionId: sessionB,
    });
    // Locking the parent tmp root (outside the per-session target) refuses directory unlink
    // for its owner without allowing reclaim to chmod outside target: reclaim returns that
    // refusal while the sibling instance's session still reclaims normally.
    const lockedTmpParent = path.join(userRoot, "runtime-instances", "codex-reclaim-refused", "tmp");
    const lockedRoot = sessionTemp(userRoot, "codex-reclaim-refused", sessionA);
    mkdirSync(path.join(lockedRoot, "scratch"));
    writeFileSync(path.join(lockedRoot, "scratch", "payload.txt"), "one-off fixture");
    chmodSync(lockedTmpParent, 0o500);
    try {
      const refused = store.reclaimRuntimeTempDirectory("codex-reclaim-refused", sessionA);
      assert.equal(refused instanceof Error, true);
      assert.equal(typeof (refused as NodeJS.ErrnoException).message, "string");
      assert.equal(existsSync(sessionTemp(userRoot, "codex-reclaim-refused", sessionA)), true);
      assert.equal(store.reclaimRuntimeTempDirectory("codex-reclaim-sibling", sessionB), null);
      assert.equal(existsSync(sessionTemp(userRoot, "codex-reclaim-sibling", sessionB)), false);
    } finally {
      // Unlock for the cleanup below.
      chmodSync(lockedTmpParent, 0o700);
    }
  } finally {
    removeTempRepository(userRoot);
  }
});

test("reclaim removes 0555/0444 read-only subtrees inside session temp without chmodding or deleting symlink targets", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-reclaim-readonly-"));
  const outsideRoot = path.join(userRoot, "outside-target");
  const outsideDir = path.join(outsideRoot, "readonly-dir");
  const outsideFile = path.join(outsideRoot, "readonly-file.txt");
  const outsideNestedFile = path.join(outsideDir, "nested.txt");
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-readonly",
      name: "Codex ReadOnly",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-readonly" },
    });
    await store.prepareLaunch("codex-readonly", {
      cwd: "/workspace/repo",
      prompt: sessionA,
      runtimeSessionId: sessionA,
    });

    // Outside read-only targets referenced only by symlinks inside session temp.
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "outside-file-content");
    writeFileSync(outsideNestedFile, "outside-nested-content");
    chmodSync(outsideFile, 0o444);
    chmodSync(outsideNestedFile, 0o444);
    chmodSync(outsideDir, 0o555);

    // Real read-only subdirectories and files inside the per-session temp directory.
    const sessionRoot = sessionTemp(userRoot, "codex-readonly", sessionA);
    const readonlySubdir = path.join(sessionRoot, "lab-sync-EKrpOT", "workspace", "oss");
    const readonlyLeaf = path.join(readonlySubdir, "readonly.txt");
    mkdirSync(readonlySubdir, { recursive: true });
    writeFileSync(readonlyLeaf, "read-only artifact");
    symlinkSync(outsideFile, path.join(sessionRoot, "outside-file-link"));
    symlinkSync(outsideDir, path.join(sessionRoot, "outside-dir-link"));
    chmodSync(readonlyLeaf, 0o444);
    chmodSync(readonlySubdir, 0o555);
    chmodSync(path.dirname(readonlySubdir), 0o555);

    const result = store.reclaimRuntimeTempDirectory("codex-readonly", sessionA);
    assert.equal(result, null, "reclaim must succeed on read-only 0555/0444 subtrees inside session temp");
    assert.equal(existsSync(sessionRoot), false, "session temp directory must be completely removed");

    // Negative control: symlink targets outside the session temp dir must remain untouched.
    assert.equal(existsSync(outsideFile), true, "outside symlinked file must not be deleted");
    assert.equal(readFileSync(outsideFile, "utf8"), "outside-file-content");
    assert.equal(existsSync(outsideDir), true, "outside symlinked directory must not be deleted");
    assert.equal(existsSync(outsideNestedFile), true, "file inside outside symlinked dir must not be deleted");
    assert.equal(readFileSync(outsideNestedFile, "utf8"), "outside-nested-content");
    if (process.platform !== "win32") {
      assert.equal(lstatSync(outsideFile).mode & 0o777, 0o444, "outside symlinked file mode must not be relaxed");
      assert.equal(lstatSync(outsideDir).mode & 0o777, 0o555, "outside symlinked dir mode must not be relaxed");
      assert.equal(lstatSync(outsideNestedFile).mode & 0o777, 0o444, "outside nested file mode must not be relaxed");
    }
  } finally {
    if (existsSync(outsideDir)) chmodSync(outsideDir, 0o700);
    if (existsSync(outsideNestedFile)) chmodSync(outsideNestedFile, 0o600);
    if (existsSync(outsideFile)) chmodSync(outsideFile, 0o600);
    removeTempRepository(userRoot);
  }
});

test("the settled-session sweep reclaims only settled per-run directories it owns", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-temp-sweep-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-sweep",
      name: "Codex Sweep",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-sweep" },
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-sweep-operator",
      name: "Codex Sweep Operator",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      isolationState: "operator-environment",
      codex: {},
      auth: { mode: "subscription" },
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-sweep-locked",
      name: "Codex Sweep Locked",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-sweep-locked" },
    });
    await store.prepareLaunch("codex-sweep-locked", {
      cwd: "/workspace/repo",
      prompt: sessionA,
      runtimeSessionId: sessionA,
    });
    for (const session of [sessionB, sessionC, sessionD]) {
      await store.prepareLaunch("codex-sweep", {
        cwd: "/workspace/repo",
        prompt: session,
        runtimeSessionId: session,
      });
    }
    // An operator-environment instance never owns per-run directories; one planted manually
    // under its state root must stay untouched, as must non-session entries in the tmp root.
    const operatorSession = sessionTemp(userRoot, "codex-sweep-operator", sessionA);
    mkdirSync(operatorSession, { recursive: true });
    const sweepTmpRoot = path.join(userRoot, "runtime-instances", "codex-sweep", "tmp");
    mkdirSync(path.join(sweepTmpRoot, "operator-notes"));
    writeFileSync(path.join(sweepTmpRoot, "runtime_ffffffffffffffffffffffff"), "a file, not a session directory\n");
    // sessionA: settled but parent tmp root is locked (cannot unlink without chmodding outside target);
    // sessionB: still live; sessionC: settled; sessionD: settled.
    const lockedTmpParent = path.join(userRoot, "runtime-instances", "codex-sweep-locked", "tmp");
    const lockedRoot = sessionTemp(userRoot, "codex-sweep-locked", sessionA);
    mkdirSync(path.join(lockedRoot, "scratch"));
    writeFileSync(path.join(lockedRoot, "scratch", "payload.txt"), "one-off fixture");
    chmodSync(lockedTmpParent, 0o500);
    try {
      assert.deepEqual(
        store.listRuntimeTempSessionIds(),
        [sessionA, sessionB, sessionC, sessionD].sort(),
        "the sweep enumerates only spawner-minted session directories in enforced instances",
      );
      const failures = store.reclaimSettledRuntimeTempDirectories([sessionA, sessionC, sessionD]);
      assert.deepEqual(
        failures.map((failure) => [failure.instanceId, failure.runtimeSessionId]),
        [["codex-sweep-locked", sessionA]],
      );
      assert.equal(failures[0]?.error instanceof Error, true);
      assert.equal(existsSync(sessionTemp(userRoot, "codex-sweep-locked", sessionA)), true, "locked directory stays");
      assert.equal(existsSync(sessionTemp(userRoot, "codex-sweep", sessionB)), true, "live session stays");
      assert.equal(existsSync(sessionTemp(userRoot, "codex-sweep", sessionC)), false, "settled session reclaimed");
      assert.equal(existsSync(sessionTemp(userRoot, "codex-sweep", sessionD)), false, "settled session reclaimed");
      assert.equal(existsSync(operatorSession), true, "another instance's directories stay");
      assert.equal(existsSync(path.join(sweepTmpRoot, "operator-notes")), true, "non-session entries stay");
    } finally {
      // Unlock for the cleanup below.
      chmodSync(lockedTmpParent, 0o700);
    }
  } finally {
    removeTempRepository(userRoot);
  }
});

test("a repository sweep preserves another repository's live, settled and unregistered temp directories", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-two-repos-"));
  try {
    const repoA = path.join(userRoot, "repo-a"),
      repoB = path.join(userRoot, "repo-b");
    mkdirSync(repoA);
    mkdirSync(repoB);
    const store = openRuntimeInstanceStore({ userRoot, discover: () => [observed], resolveCredential: () => "secret" });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-shared",
      name: "Shared",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "api-key", credentialRef: "credential:v1:shared" },
    });
    const ids = Array.from({ length: 6 }, (_, index) => `runtime_${String(index + 1).repeat(24)}`);
    for (const [index, runtimeSessionId] of ids.entries()) {
      await store.prepareLaunch("codex-shared", {
        cwd: index < 3 ? repoA : repoB,
        prompt: "Fixture",
        runtimeSessionId,
      });
      writeFileSync(path.join(sessionTemp(userRoot, "codex-shared", runtimeSessionId), "scratch"), "payload");
    }
    const sweep = (
      rootDir: string,
      entries: {
        readonly runtimeSessionId: string;
        readonly attemptSettled?: boolean;
        readonly groupSettled?: boolean;
        readonly process?: "alive" | "unknown";
        readonly outcome?: "succeeded" | "failed";
      }[],
    ) =>
      sweepSettledRuntimeTempDirectories({
        input: {
          rootDir,
          reclaimSettledRuntimeTempDirectories: store.reclaimSettledRuntimeTempDirectories,
          listRuntimeTempSessionIds: store.listRuntimeTempSessionIds,
          remote: {
            readDispatchLifecycle: lifecycleReadFor(
              entries.map((entry) => ({
                ...entry,
                dispatchId: `dispatch-${entry.runtimeSessionId}`,
                instanceId: "codex-shared",
              })),
            ),
          },
        },
        processes: new Map(),
        exiting: new Set(),
      } as never);
    await sweep(repoA, []);
    for (const id of ids)
      assert.equal(existsSync(sessionTemp(userRoot, "codex-shared", id)), true, "empty repo owns none");
    await sweep(repoA, [
      { runtimeSessionId: ids[0]!, process: "alive" },
      { runtimeSessionId: ids[1]!, attemptSettled: true, groupSettled: true, outcome: "succeeded" },
    ]);
    for (const [index, id] of ids.entries())
      assert.equal(
        existsSync(sessionTemp(userRoot, "codex-shared", id)),
        index !== 1,
        "A reclaims only its settled session; A/B live and orphan plus B settled stay",
      );
    await sweep(repoB, [
      { runtimeSessionId: ids[3]!, process: "alive" },
      { runtimeSessionId: ids[4]!, attemptSettled: true, groupSettled: true, outcome: "failed" },
    ]);
    for (const [index, id] of ids.entries())
      assert.equal(
        existsSync(sessionTemp(userRoot, "codex-shared", id)),
        index !== 1 && index !== 4,
        "B reclaims only its settled session; both repositories' live and orphan stay",
      );
  } finally {
    removeTempRepository(userRoot);
  }
});

describe("agent-runtime-instance-effort", () => {
  const observed: RuntimeInstallationWitness = {
    installationId: "claude-installation-test",
    kindId: "claude",
    executablePath: "/opt/runtime-test/claude",
    version: "2.1.305 (Claude Code)",
    observedAt: "2026-09-13T00:00:00.000Z",
  };

  type EffortConfiguration = { readonly configuration: { readonly effort: string | null } };
  type CodexEffortConfiguration = { readonly configuration: { readonly reasoningEffort: string | null } };

  function installationWitness(kindId: "codex" | "codex-acp" | "agy" | "zcode"): RuntimeInstallationWitness {
    return {
      installationId: `${kindId}-installation-test`,
      kindId,
      executablePath: `/opt/runtime-test/${kindId}`,
      version: "1.0.0",
      observedAt: "2026-09-13T00:00:00.000Z",
    };
  }

  test("effort rides the create and update write paths for every kind that declares it", () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-claude-effort-"));
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        discover: () => [
          observed,
          installationWitness("codex"),
          installationWitness("agy"),
          installationWitness("zcode"),
        ],
      });
      const created = store.command({
        kind: "runtime-instance-create",
        instanceId: "claude-effort",
        name: "Claude Effort",
        kindId: "claude",
        installationId: observed.installationId,
        providerId: "anthropic",
        models: ["claude-fable-5"],
        claude: { effort: "high" },
        authMode: "subscription",
      });
      assert.equal((created.instance as EffortConfiguration).configuration.effort, "high");
      // A value replaces the stored preset and leaves the rest of the kind config alone.
      const replaced = store.command({
        kind: "runtime-instance-update",
        instanceId: "claude-effort",
        effort: "xhigh",
      });
      assert.equal((replaced.instance as EffortConfiguration).configuration.effort, "xhigh");
      // An unrelated update does not touch the stored preset.
      const renamed = store.command({
        kind: "runtime-instance-update",
        instanceId: "claude-effort",
        name: "Claude Effort Edited",
      });
      assert.equal((renamed.instance as EffortConfiguration).configuration.effort, "xhigh");
      // An explicit empty effort clears back to the provider default.
      const cleared = store.command({
        kind: "runtime-instance-update",
        instanceId: "claude-effort",
        effort: "",
      });
      assert.equal((cleared.instance as EffortConfiguration).configuration.effort, null);
      // Values outside the create-time vocabulary are rejected by the same validation.
      assert.throws(
        () => store.command({ kind: "runtime-instance-update", instanceId: "claude-effort", effort: "ultra" }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
      // The effort write path is declaration-driven: every kind whose catalog entry declares
      // an effort configuration field can update it under that field's own name.
      store.command({
        kind: "runtime-instance-create",
        instanceId: "codex-effort",
        name: "Codex Effort",
        kindId: "codex",
        installationId: "codex-installation-test",
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        codex: { reasoningEffort: "high" },
        authMode: "subscription",
      });
      const codexReplaced = store.command({
        kind: "runtime-instance-update",
        instanceId: "codex-effort",
        effort: "xhigh",
      });
      assert.equal((codexReplaced.instance as CodexEffortConfiguration).configuration.reasoningEffort, "xhigh");
      const codexRenamed = store.command({
        kind: "runtime-instance-update",
        instanceId: "codex-effort",
        name: "Codex Effort Edited",
      });
      assert.equal(
        (codexRenamed.instance as CodexEffortConfiguration).configuration.reasoningEffort,
        "xhigh",
        "an unrelated update preserves the stored codex effort",
      );
      const codexCleared = store.command({
        kind: "runtime-instance-update",
        instanceId: "codex-effort",
        effort: "",
      });
      assert.equal((codexCleared.instance as CodexEffortConfiguration).configuration.reasoningEffort, null);
      assert.throws(
        () => store.command({ kind: "runtime-instance-update", instanceId: "codex-effort", effort: "ultra" }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
      store.command({
        kind: "runtime-instance-create",
        instanceId: "agy-effort",
        name: "AGY Effort",
        kindId: "agy",
        installationId: "agy-installation-test",
        providerId: "google",
        models: ["gemini-3.1-pro-low"],
        agy: { effort: "high" },
        authMode: "subscription",
      });
      const agyReplaced = store.command({
        kind: "runtime-instance-update",
        instanceId: "agy-effort",
        effort: "low",
      });
      assert.equal((agyReplaced.instance as EffortConfiguration).configuration.effort, "low");
      const agyCleared = store.command({
        kind: "runtime-instance-update",
        instanceId: "agy-effort",
        effort: "",
      });
      assert.equal((agyCleared.instance as EffortConfiguration).configuration.effort, null);
      // agy's own vocabulary (low|medium|high|xhigh|max) applies on update just as it does on create.
      const agyXhigh = store.command({
        kind: "runtime-instance-update",
        instanceId: "agy-effort",
        effort: "xhigh",
      });
      assert.equal((agyXhigh.instance as EffortConfiguration).configuration.effort, "xhigh");
      const agyMax = store.command({
        kind: "runtime-instance-update",
        instanceId: "agy-effort",
        effort: "max",
      });
      assert.equal((agyMax.instance as EffortConfiguration).configuration.effort, "max");
      assert.throws(
        () => store.command({ kind: "runtime-instance-update", instanceId: "agy-effort", effort: "minimal" }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
      assert.throws(
        () => store.command({ kind: "runtime-instance-update", instanceId: "agy-effort", effort: "ultra" }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
      // zcode declares no effort field at all, so the update write path rejects it.
      store.command({
        kind: "runtime-instance-create",
        instanceId: "zcode-effort",
        name: "ZCode Effort",
        kindId: "zcode",
        installationId: "zcode-installation-test",
        providerId: "zai",
        models: ["glm-5.3-air"],
        authMode: "subscription",
      });
      assert.throws(
        () => store.command({ kind: "runtime-instance-update", instanceId: "zcode-effort", effort: "high" }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("stored effort reaches launch flags for agy and config.toml for codex when dispatch sends none", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-effort-launch-"));
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        env: { HOME: "/operator/home", PATH: "/bin" },
        discover: () => [installationWitness("codex"), installationWitness("agy")],
        resolveCredential: () => "instance-secret",
        subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
      });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "agy-stored-effort",
        name: "AGY Stored Effort",
        kindId: "agy",
        installationId: "agy-installation-test",
        providerId: "google",
        models: ["gemini-3.1-pro-low"],
        agy: { effort: "high" },
        authMode: "subscription",
      });
      // The launch flag is the stored value's only consumption channel, so it rides
      // every launch even when the dispatch sends no effort of its own.
      const stored = await store.prepareLaunch("agy-stored-effort", {
        cwd: "/workspace/repo",
        prompt: "Stored",
      });
      assert.deepEqual(stored.args, [
        "--output-format",
        "stream-json",
        "--print-timeout",
        "0",
        "--model",
        "gemini-3.1-pro-low",
        "--dangerously-skip-permissions",
        "--effort",
        "high",
      ]);
      assert.equal(stored.definition.reasoningEffort, "high");
      // A request-level effort still wins over the stored one, including xhigh and max.
      const overridden = await store.prepareLaunch("agy-stored-effort", {
        cwd: "/workspace/repo",
        prompt: "Override",
        effort: "xhigh",
      });
      assert.equal(overridden.args[overridden.args.indexOf("--effort") + 1], "xhigh");
      const overriddenMax = await store.prepareLaunch("agy-stored-effort", {
        cwd: "/workspace/repo",
        prompt: "Override max",
        effort: "max",
      });
      assert.equal(overriddenMax.args[overriddenMax.args.indexOf("--effort") + 1], "max");
      await assert.rejects(
        store.prepareLaunch("agy-stored-effort", {
          cwd: "/workspace/repo",
          prompt: "Reject minimal",
          effort: "minimal",
        }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
      await assert.rejects(
        store.prepareLaunch("agy-stored-effort", { cwd: "/workspace/repo", prompt: "Reject ultra", effort: "ultra" }),
        (error: unknown) => codedAs(error, "invalid_runtime_effort"),
      );
      assert.equal(store.read("agy-stored-effort")?.agy.effort, "high");
      store.command({
        kind: "runtime-instance-create",
        instanceId: "codex-stored-effort",
        name: "Codex Stored Effort",
        kindId: "codex",
        installationId: "codex-installation-test",
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        codex: { reasoningEffort: "high" },
        authMode: "api-key",
        credentialRef: "credential:v1:codex-stored-effort",
      });
      // codex materializes the stored effort into config.toml instead, so launch args
      // carry no effort of their own when the dispatch sends none.
      const codexLaunch = await store.prepareLaunch("codex-stored-effort", {
        cwd: "/workspace/repo",
        prompt: "Config only",
      });
      assert.equal(codexLaunch.args.includes("model_reasoning_effort"), false);
      assert.match(
        readFileSync(path.join(codexLaunch.env.CODEX_HOME!, "config.toml"), "utf8"),
        /model_reasoning_effort = "high"/u,
      );
      assert.equal(codexLaunch.definition.reasoningEffort, "high");
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("Codex instances without a declared effort preserve the provider default", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-codex-default-effort-"));
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        env: { HOME: "/operator/home", PATH: "/bin" },
        discover: () => [installationWitness("codex")],
        resolveCredential: () => "instance-secret",
      });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "codex-default-effort",
        name: "Codex Default Effort",
        kindId: "codex",
        installationId: "codex-installation-test",
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "api-key",
        credentialRef: "credential:v1:codex-default-effort",
      });
      const launch = await store.prepareLaunch("codex-default-effort", {
        cwd: "/workspace/repo",
        prompt: "Use the instance default.",
      });
      assert.equal(launch.definition.reasoningEffort, null);
      assert.doesNotMatch(
        readFileSync(path.join(launch.env.CODEX_HOME!, "config.toml"), "utf8"),
        /model_reasoning_effort/u,
      );
      const explicit = await store.prepareLaunch("codex-default-effort", {
        cwd: "/workspace/repo",
        prompt: "Use an explicit override.",
        effort: "low",
      });
      assert.equal(explicit.definition.reasoningEffort, "low");
      assert.ok(explicit.args.includes('model_reasoning_effort="low"'));
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("codex-acp stored and requested effort reach the ACP launch manifest", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-codex-acp-effort-"));
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        env: { HOME: "/operator/home", PATH: "/bin" },
        discover: () => [installationWitness("codex-acp")],
        resolveCredential: () => "instance-secret",
      });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "codex-acp-effort",
        name: "Codex ACP Effort",
        kindId: "codex-acp",
        installationId: "codex-acp-installation-test",
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        "codex-acp": { reasoningEffort: "high" },
        authMode: "api-key",
        credentialRef: "credential:v1:codex-acp-effort",
      });
      const stored = await store.prepareLaunch("codex-acp-effort", {
          cwd: "/workspace/repo",
          prompt: "Stored effort",
        }),
        overridden = await store.prepareLaunch("codex-acp-effort", {
          cwd: "/workspace/repo",
          prompt: "Request effort",
          effort: "max",
        });
      assert.equal(stored.effort, "high");
      assert.equal(stored.authMode, "api-key");
      assert.equal(stored.acpApiKey, "instance-secret");
      assert.equal(JSON.stringify(stored.env).includes("instance-secret"), false);
      assert.equal(stored.definition.reasoningEffort, "high");
      assert.equal(overridden.effort, "max");
      assert.equal(overridden.definition.reasoningEffort, "max");
      assert.equal(store.read("codex-acp-effort")?.["codex-acp"].reasoningEffort, "high");
    } finally {
      removeTempRepository(userRoot);
    }
  });

  function codedAs(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && error.code === code;
  }
});

describe("agent-runtime-instance-legacy-migration", () => {
  const observed: RuntimeInstallationWitness = {
    installationId: "codex-installation-test",
    kindId: "codex",
    executablePath: "/opt/runtime-test/codex",
    version: "0.146.1",
    observedAt: "2026-08-15T00:00:00.000Z",
  };

  test("legacy runtime instance records migrate once to schema v2 on read", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-instance-migration-"));
    try {
      writeFileSync(
        path.join(userRoot, "runtime-instances.json"),
        `${JSON.stringify({ schema: "runtime-instances/v1", instances: [{ schemaVersion: 1, instanceId: "codex-legacy", name: "Legacy", kindId: "codex", installationId: observed.installationId, providerId: "openai", model: "gpt-5.6-sol", auth: { mode: "subscription" } }] })}\n`,
      );
      const store = openRuntimeInstanceStore({ userRoot, discover: () => [observed] });
      assert.deepEqual(store.read("codex-legacy"), {
        schemaVersion: 2,
        instanceId: "codex-legacy",
        name: "Legacy",
        installationId: observed.installationId,
        installationIdentity: "path-entry/v1",
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        // dec_DA1602487428A58E8B446ECE38/CH3: existing configurations default to tier 1.
        tier: 1,
        credentialSource: "operator",
        permissionMode: "bypass",
        isolationState: "operator-environment",
        auth: { mode: "subscription" },
        kindId: "codex",
        codex: {},
      });
      assert.equal(
        JSON.parse(readFileSync(path.join(userRoot, "runtime-instances.json"), "utf8")).instances[0].schemaVersion,
        2,
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("one same-kind witness automatically migrates a legacy installation binding once without moving instance state", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-installation-migration-")),
      target = path.join(userRoot, "runtime-instances.json"),
      stateRoot = path.join(userRoot, "runtime-instances", "claude-upgrade"),
      stateMarker = path.join(stateRoot, "state-marker"),
      current = {
        installationId: "claude_stable_entry",
        kindId: "claude" as const,
        executablePath: "/opt/runtime-test/versions/2.1.240",
        version: "2.1.305 (Claude Code)",
        observedAt: "2026-08-23T00:00:00.000Z",
      };
    try {
      mkdirSync(stateRoot, { recursive: true });
      writeFileSync(stateMarker, "preserved");
      writeFileSync(
        target,
        `${JSON.stringify({ schema: "runtime-instances/v1", instances: [{ schemaVersion: 2, instanceId: "claude-upgrade", name: "Claude Upgrade", kindId: "claude", installationId: "claude_version_2_1_237", providerId: "anthropic", models: ["sonnet"], defaultModel: "sonnet", enabled: true, permissionMode: "bypass", isolationState: "operator-environment", claude: {}, auth: { mode: "subscription" } }] })}\n`,
      );
      const store = openRuntimeInstanceStore({
          userRoot,
          discover: () => [current],
          subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
        }),
        migrated = store.read("claude-upgrade")!;
      assert.equal(migrated.installationId, current.installationId);
      assert.equal(migrated.installationIdentity, "path-entry/v1");
      assert.deepEqual(migrated.auth, { mode: "subscription" });
      assert.equal(readFileSync(stateMarker, "utf8"), "preserved");
      assert.equal(
        (await store.prepareLaunch("claude-upgrade", { cwd: "/workspace/repo", prompt: "Continue" })).installation
          .installationId,
        current.installationId,
      );
      const firstMtime = statSync(target).mtimeMs,
        firstContents = readFileSync(target, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 20));
      store.read("claude-upgrade");
      assert.equal(readFileSync(target, "utf8"), firstContents);
      assert.equal(statSync(target).mtimeMs, firstMtime);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("legacy installation migration refuses zero or multiple same-kind witnesses and gives executable repair commands", async () => {
    const candidates = [
      {
        installationId: "claude_candidate_one",
        kindId: "claude" as const,
        executablePath: "/opt/runtime-test/claude-one",
        version: "2.1.305 (Claude Code)",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      {
        installationId: "claude_candidate_two",
        kindId: "claude" as const,
        executablePath: "/opt/runtime-test/claude-two",
        version: "2.1.305 (Claude Code)",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
    ];
    for (const [name, witnessed] of [
      ["zero", []],
      ["multiple", candidates],
    ] as const) {
      const userRoot = mkdtempSync(path.join(tmpdir(), `ha-runtime-installation-${name}-`)),
        target = path.join(userRoot, "runtime-instances.json");
      try {
        writeFileSync(
          target,
          `${JSON.stringify({ schema: "runtime-instances/v1", instances: [{ schemaVersion: 2, instanceId: `claude-${name}`, name: `Claude ${name}`, kindId: "claude", installationId: "claude_old_version", providerId: "anthropic", models: ["sonnet"], defaultModel: "sonnet", enabled: true, permissionMode: "bypass", isolationState: "operator-environment", claude: {}, auth: { mode: "subscription" } }] })}\n`,
        );
        const store = openRuntimeInstanceStore({
            userRoot,
            discover: () => witnessed,
            subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
          }),
          config = store.read(`claude-${name}`)!;
        assert.equal(config.installationId, "claude_old_version");
        assert.equal(config.installationIdentity, undefined);
        const readiness = await store.authStatus(`claude-${name}`);
        assert.equal(readiness.code, "runtime_installation_not_found");
        await assert.rejects(
          store.prepareLaunch(`claude-${name}`, { cwd: "/workspace/repo", prompt: "Continue" }),
          (error: unknown) =>
            codedAs(error, "runtime_installation_not_found") &&
            error instanceof Error &&
            error.message === readiness.hint,
        );
        if (name === "zero")
          assert.match(
            readiness.hint!,
            /ha runtime instance list.*ha runtime instance update claude-zero --installation <installation-id>/u,
          );
        else {
          for (const candidate of candidates) {
            // The version carries its provider frame ("2.1.305 (Claude Code)"), so it is quoted
            // literally instead of compiled as a pattern.
            assert.ok(readiness.hint!.includes(`${candidate.installationId} (${candidate.version})`));
            assert.ok(
              readiness.hint!.includes(
                `ha runtime instance update claude-multiple --installation ${candidate.installationId}`,
              ),
            );
          }
          store.command({
            kind: "runtime-instance-update",
            instanceId: "claude-multiple",
            installationId: candidates[0]!.installationId,
          });
          assert.equal(store.read("claude-multiple")!.installationIdentity, "path-entry/v1");
          assert.equal(
            (await store.prepareLaunch("claude-multiple", { cwd: "/workspace/repo", prompt: "Continue" })).installation
              .installationId,
            candidates[0]!.installationId,
          );
        }
      } finally {
        removeTempRepository(userRoot);
      }
    }
  });

  test("flat schema v2 runtime config normalizes into its kind section on read", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-instance-v2-migration-"));
    try {
      writeFileSync(
        path.join(userRoot, "runtime-instances.json"),
        `${JSON.stringify({ schema: "runtime-instances/v1", instances: [{ schemaVersion: 2, instanceId: "codex-flat", name: "Flat", kindId: "codex", installationId: observed.installationId, providerId: "sidecar", models: ["gpt-5.6-sol"], defaultModel: "gpt-5.6-sol", enabled: true, reasoningEffort: "high", baseUrl: "http://127.0.0.1:1/v1", auth: { mode: "subscription" } }] })}\n`,
      );
      const store = openRuntimeInstanceStore({ userRoot, discover: () => [observed] }),
        config = store.read("codex-flat");
      assert.deepEqual(config?.codex, { reasoningEffort: "high", baseUrl: "http://127.0.0.1:1/v1" });
      const persisted = JSON.parse(readFileSync(path.join(userRoot, "runtime-instances.json"), "utf8")).instances[0];
      assert.deepEqual(persisted.codex, config?.codex);
      assert.equal("reasoningEffort" in persisted, false);
      assert.equal("baseUrl" in persisted, false);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("flat Claude effort from schema v2 migrates into Claude configuration", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-claude-v2-migration-")),
      claude = {
        ...observed,
        installationId: "claude-installation-test",
        kindId: "claude" as const,
        executablePath: "/opt/runtime-test/claude",
        version: "2.1.305 (Claude Code)",
      };
    try {
      writeFileSync(
        path.join(userRoot, "runtime-instances.json"),
        `${JSON.stringify({ schema: "runtime-instances/v1", instances: [{ schemaVersion: 2, instanceId: "claude-flat", name: "Claude Flat", kindId: "claude", installationId: claude.installationId, providerId: "anthropic", models: ["claude-fable-5"], defaultModel: "claude-fable-5", enabled: true, reasoningEffort: "high", baseUrl: "https://gateway.example.test/v1", auth: { mode: "subscription" } }] })}\n`,
      );
      const store = openRuntimeInstanceStore({ userRoot, discover: () => [claude] });
      assert.deepEqual(store.read("claude-flat")?.claude, {
        effort: "high",
        baseUrl: "https://gateway.example.test/v1",
      });
      const persisted = JSON.parse(readFileSync(path.join(userRoot, "runtime-instances.json"), "utf8")).instances[0];
      assert.deepEqual(persisted.claude, { effort: "high", baseUrl: "https://gateway.example.test/v1" });
      assert.equal("reasoningEffort" in persisted, false);
      assert.equal("codex" in persisted, false);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  function codedAs(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && error.code === code;
  }
});
