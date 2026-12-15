// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import {
  createRuntimeFixture,
  eventuallyFile,
  eventuallyNotification,
  installIdentities,
  run as runRuntimeCli,
  runMaybe as runRuntimeCliMaybe,
  seedTask,
  readPublishedDispatch,
  recoverLatest,
  runtimeInvariantEvidence,
  eventuallyRuntimeStatus,
  processAlive,
  readDispatchRecords,
  runMaybe,
} from "./runtime-cli.fixtures.ts";
import { readDaemonPid } from "@harness-anything/daemon/internal/runtime";
import { waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { signInProcessPolicyTestUser } from "../../daemon/test/keycloak-process-policy.fixtures.ts";
import { spawn } from "node:child_process";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { createRuntimeCallbackRelay } from "@harness-anything/daemon/internal/runtime-callback-relay";
import { writeFleetEdgeConfig } from "@harness-anything/daemon/internal/client/fleet-edge-config";
import { perUserSocketRoot } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { currentDaemonProtocolVersion } from "@harness-anything/daemon/internal/protocol/version";
import * as shared from "./daemon-autostart-cli.fixture.ts";
import { safePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { runCommandThroughDaemon } from "../src/daemon/client.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

describe("runtime-instance-cli", () => {
  test("real CLI performs machine runtime instance CRUD through an isolated resident daemon", async () => {
    // Runtime installations are witnessed by scanning PATH for `claude`/`codex`, so the
    // fixture puts its own on PATH: asserting that some runtime happens to be installed
    // would assert a property of the host, which is false on every clean machine.
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-instance-cli-")),
      userRoot = path.join(root, "user"),
      binRoot = path.join(root, "bin"),
      fixtureVersion = "0.0.0-runtime-instance-fixture";
    mkdirSync(binRoot, { recursive: true });
    for (const kind of ["claude", "codex", "codex-acp"] as const)
      writeProviderExecutable(path.join(binRoot, kind), `console.log("${kind} ${fixtureVersion}");\n`);
    const env = {
      ...process.env,
      HOME: path.join(root, "home"),
      CODEX_HOME: undefined,
      CLAUDE_CONFIG_DIR: undefined,
      PATH: [
        binRoot,
        ...(process.env.PATH ?? "")
          .split(path.delimiter)
          .filter((entry) => ["codex", "codex.cmd", "codex.exe"].every((name) => !existsSync(path.join(entry, name)))),
      ].join(path.delimiter),
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: "runtime-instance-test",
    };
    try {
      assert.equal((await run(root, env, ["daemon", "start", "--service"])).ok, true);
      const initial = await run(root, env, ["runtime", "instance", "list"]),
        installations = initial.installations as Array<{
          installationId: string;
          kindId: "claude" | "codex";
          version: string;
        }>;
      const installation = installations.find(
        ({ kindId, version }) => kindId === "codex" && version === `codex ${fixtureVersion}`,
      );
      assert.ok(installation, JSON.stringify(initial));
      const created = await run(root, env, [
        "runtime",
        "instance",
        "create",
        "--tier",
        "2",
        "--id",
        "cli-isolated",
        "--name",
        "CLI Isolated",
        "--kind",
        installation.kindId,
        "--provider",
        "codex_local_access",
        "--model",
        "runtime-test-model",
        "--effort",
        "high",
        "--fast",
        "--base-url",
        "http://127.0.0.1:1/v1",
        "--wire-api",
        "responses",
        "--requires-openai-auth",
        "--http-header",
        "X-Harness-Probe=present",
        "--auth",
        "api-key",
        "--credential-ref",
        "keychain:harness/cli-isolated",
      ]);
      assert.equal((created.instance as Record<string, unknown>).isolationState, "enforced");
      const shown = await run(root, env, ["runtime", "instance", "show", "cli-isolated"]),
        probed = await run(root, env, ["runtime", "instance", "show", "cli-isolated", "--probe"]),
        listed = await run(root, env, ["runtime", "instance", "list"]);
      // Background auth warmup can settle a legacy `keychain:` lookup between `create` and `show`
      // (synchronously on non-macOS hosts), moving authReadiness from `runtime_auth_not_checked` to
      // `runtime_credential_unavailable`. Assert every other field matches verbatim and validate
      // `authReadiness` explicitly.
      const { authReadiness: shownReadiness, ...shownInstance } = shown.instance as Record<string, unknown>,
        { authReadiness: _createdReadiness, ...createdInstance } = created.instance as Record<string, unknown>;
      assert.deepEqual(shownInstance, createdInstance);
      const readinessRecord = shownReadiness as Record<string, unknown>;
      assert.equal(readinessRecord.status, "not-ready");
      assert.ok(
        readinessRecord.code === "runtime_auth_not_checked" ||
          readinessRecord.code === "runtime_credential_unavailable",
        JSON.stringify(readinessRecord),
      );
      assert.equal((shown.instance as Record<string, unknown>).tier, 2);
      await run(root, env, ["runtime", "instance", "update", "cli-isolated", "--tier", "1"]);
      assert.equal(
        ((await run(root, env, ["runtime", "instance", "show", "cli-isolated"])).instance as Record<string, unknown>)
          .tier,
        1,
      );
      assert.deepEqual((shown.instance as Record<string, unknown>).configuration, {
        reasoningEffort: "high",
        fast: true,
        webSearch: "disabled",
        baseUrl: "http://127.0.0.1:1/v1",
        baseUrlConfigured: true,
        wire_api: "responses",
        requires_openai_auth: true,
        http_headers: { "X-Harness-Probe": "present" },
      });
      assert.equal((listed.instances as Array<Record<string, unknown>>).length, 1);
      assert.equal((shown.instance as Record<string, unknown>).permissionMode, "bypass");
      assert.equal((shown.instance as Record<string, unknown>).mcpPolicy, "disabled");
      assert.match(renderCliReceipt(shown).text, /permissionMode: bypass/u);
      assert.match(renderCliReceipt(shown).text, /mcpPolicy: disabled/u);
      await run(root, env, ["runtime", "instance", "update", "cli-isolated", "--mcp-policy", "inherit"]);
      assert.equal(
        ((await run(root, env, ["runtime", "instance", "show", "cli-isolated"])).instance as Record<string, unknown>)
          .mcpPolicy,
        "inherit",
      );
      await run(root, env, ["runtime", "instance", "update", "cli-isolated", "--mcp-policy", "disabled"]);
      assert.equal(
        ((await run(root, env, ["runtime", "instance", "show", "cli-isolated"])).instance as Record<string, unknown>)
          .mcpPolicy,
        "disabled",
      );
      for (const permissionMode of ["bypass", "read-only", "workspace-write"]) {
        await run(root, env, ["runtime", "instance", "update", "cli-isolated", "--permission-mode", permissionMode]);
        const updatedShow = await run(root, env, ["runtime", "instance", "show", "cli-isolated"]),
          updatedProbe = await run(root, env, ["runtime", "instance", "show", "cli-isolated", "--probe"]),
          updatedList = await run(root, env, ["runtime", "instance", "list"]);
        for (const receipt of [updatedShow, updatedProbe]) {
          assert.equal((receipt.instance as Record<string, unknown>).permissionMode, permissionMode);
          assert.match(renderCliReceipt(receipt).text, new RegExp(`permissionMode: ${permissionMode}`, "u"));
        }
        assert.equal((updatedList.instances as Array<Record<string, unknown>>)[0].permissionMode, permissionMode);
        assert.match(renderCliReceipt(updatedList).text, /PERMISSION MODE/u);
        assert.ok(
          renderCliReceipt(updatedList)
            .text.split("\n")
            .some((line) => line.split("\t").includes(permissionMode)),
        );
      }
      assert.equal(
        ((probed.instance as Record<string, unknown>).authReadiness as Record<string, unknown>).status,
        "not-ready",
      );
      assert.match(String(listed.summary), /INSTALLATION\tKIND\tVERSION\tOBSERVED AT/u);
      assert.match(String(listed.summary), new RegExp(String(installation.installationId), "u"));
      for (const receipt of [created, shown, probed, listed])
        assert.doesNotMatch(JSON.stringify(receipt), /credentialRef|keychain:|executablePath/u);
      const target = path.join(userRoot, "runtime-instances.json"),
        stateRoot = path.join(userRoot, "runtime-instances", "cli-isolated"),
        codexConfig = path.join(stateRoot, "home", ".codex", "config.toml");
      assert.equal(existsSync(target), true);
      if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);
      for (const directory of [stateRoot, "home", "tmp", "run"].map((entry) =>
        entry === stateRoot ? entry : path.join(stateRoot, entry),
      )) {
        assert.equal(existsSync(directory), true, directory);
        if (process.platform !== "win32") assert.equal(statSync(directory).mode & 0o777, 0o700, directory);
      }
      const persisted = readFileSync(codexConfig, "utf8");
      assert.match(persisted, /wire_api = "responses"/u);
      assert.match(persisted, /requires_openai_auth = true/u);
      assert.match(persisted, /http_headers = \{ "X-Harness-Probe" = "present" \}/u);
      assert.doesNotMatch(`${readFileSync(target, "utf8")}\n${persisted}`, /Bearer |instance-secret|OPENAI_API_KEY/u);
      // dec_DA1602487428A58E8B446ECE38 CH1 / F-5A49386A: persisted enforced
      // Codex ACP rows must not block the real `ha runtime instance list --all` path.
      await run(root, env, [
        "runtime",
        "instance",
        "create",
        "--id",
        "cli-codex-acp",
        "--name",
        "Codex ACP",
        "--kind",
        "codex-acp",
        "--provider",
        "openai",
        "--model",
        "runtime-test-model",
        "--auth",
        "subscription",
        "--isolation",
        "enforced",
      ]);
      const withAcp = await run(root, env, ["runtime", "instance", "list", "--all"]);
      assert.equal(withAcp.ok, true);
      assert.equal(
        (withAcp.instances as Array<Record<string, unknown>>).find((row) => row.instanceId === "cli-codex-acp")
          ?.isolationState,
        "enforced",
      );
      await run(root, env, ["runtime", "instance", "delete", "cli-codex-acp"]);
      assert.equal(
        (await run(root, env, ["runtime", "instance", "delete", "cli-isolated"])).deletedInstanceId,
        "cli-isolated",
      );
      assert.equal(existsSync(stateRoot), false);
      const missing = await runMaybe(root, env, ["runtime", "instance", "show", "cli-isolated"]);
      assert.notEqual(missing.status, 0);
      assert.equal((missing.receipt.error as Record<string, unknown>).code, "runtime_instance_not_found");
    } finally {
      await stopRuntimeInstanceDaemon(root, userRoot, "runtime-instance-test", env);
      removeTempRepository(root);
    }
  });

  test("real CLI runtime instance list/show/--probe displays subscription quota windows and reset timestamps end-to-end", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-instance-quota-cli-")),
      userRoot = path.join(root, "user"),
      binRoot = path.join(root, "bin"),
      resetAt = "2026-11-28T00:00:00.000Z";
    mkdirSync(binRoot, { recursive: true });
    writeProviderExecutable(
      path.join(binRoot, "agy"),
      `
        const args = process.argv.slice(2);
        if (args[0] === "--version") { console.log("agy 1.2.2"); process.exit(0); }
        if (args[0] === "models") { console.log("gemini-4-hydrogen-low\\tmodel"); process.exit(0); }
        if (args[0] === "-p" && args[1] === "/quota") {
          console.log(JSON.stringify({
            data: {
              plan: "Ultra",
              groups: [
                {
                  group_id: "gemini",
                  display_name: "Gemini",
                  buckets: [{ bucket_id: "gemini-5h", display_name: "5h", remaining_fraction: 0.72, reset_time: ${JSON.stringify(resetAt)} }]
                }
              ]
            }
          }));
          process.exit(0);
        }
        process.exit(0);
      `,
    );
    const env = {
      ...process.env,
      HOME: path.join(root, "home"),
      PATH: [
        binRoot,
        ...(process.env.PATH ?? "")
          .split(path.delimiter)
          .filter((entry) => ["agy", "agy.cmd", "agy.exe"].every((name) => !existsSync(path.join(entry, name)))),
      ].join(path.delimiter),
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: "runtime-instance-quota-test",
    };
    try {
      assert.equal((await run(root, env, ["daemon", "start", "--service"])).ok, true);
      await run(root, env, [
        "runtime",
        "instance",
        "create",
        "--id",
        "cli-agy-quota",
        "--name",
        "CLI AGY Quota",
        "--kind",
        "agy",
        "--provider",
        "google",
        "--model",
        "gemini-4-hydrogen-low",
        "--auth",
        "subscription",
      ]);
      const probed = await run(root, env, ["runtime", "instance", "show", "cli-agy-quota", "--probe"]);
      assert.match(
        renderCliReceipt(probed).text,
        /quota: \[Ultra\] Gemini · 5h 72% \(resets 2026-11-28T00:00:00\.000Z\)/u,
      );

      // Cached non-probe list and show render the persisted quota column and reset window.
      const listed = await run(root, env, ["runtime", "instance", "list"]);
      const renderedList = renderCliReceipt(listed).text;
      assert.match(renderedList, /\tQUOTA\n/u);
      assert.match(renderedList, /\[Ultra\] Gemini · 5h 72% \(resets 2026-11-28T00:00:00\.000Z\)/u);

      const shown = await run(root, env, ["runtime", "instance", "show", "cli-agy-quota"]);
      assert.match(
        renderCliReceipt(shown).text,
        /quota: \[Ultra\] Gemini · 5h 72% \(resets 2026-11-28T00:00:00\.000Z\)/u,
      );

      // QUOTA-20: CLI health table projects still-future clocks (max of cooldownUntil & quotaExhaustedUntil)
      // and treats expired quotaExhaustedUntil as ready (never cooldown / quota_exhausted).
      const healthFile = path.join(userRoot, "runtime-provider-health.json");
      writeFileSync(
        healthFile,
        JSON.stringify({
          "cli-agy-quota": {
            instanceId: "cli-agy-quota",
            failureStreak: 0,
            cooldownUntil: null,
            frozen: false,
            frozenUntil: null,
            reason: null,
            lastFailureAt: null,
            lastResetAt: null,
            quotaExhaustedUntil: "2020-01-01T00:00:00.000Z",
            quotaObservedAt: "2020-01-01T00:00:00.000Z",
          },
        }),
        { mode: 0o600 },
      );
      const expiredList = renderCliReceipt(await run(root, env, ["runtime", "instance", "list"])).text;
      assert.match(expiredList, /cli-agy-quota\tCLI AGY Quota\tagy\tgemini-4-hydrogen-low\tenabled\tready\t-\t-/u);

      writeFileSync(
        healthFile,
        JSON.stringify({
          "cli-agy-quota": {
            instanceId: "cli-agy-quota",
            failureStreak: 1,
            cooldownUntil: "2099-01-01T01:00:00.000Z",
            frozen: false,
            frozenUntil: null,
            reason: "HTTP 503",
            lastFailureAt: "2026-11-21T10:00:00.000Z",
            lastResetAt: null,
            quotaExhaustedUntil: "2099-01-01T05:00:00.000Z",
            quotaObservedAt: "2026-11-21T10:00:00.000Z",
          },
        }),
        { mode: 0o600 },
      );
      const activeBothList = renderCliReceipt(await run(root, env, ["runtime", "instance", "list"])).text;
      assert.match(
        activeBothList,
        /cli-agy-quota\tCLI AGY Quota\tagy\tgemini-4-hydrogen-low\tenabled\tcooldown\tHTTP 503\t2099-01-01T05:00:00\.000Z/u,
      );
    } finally {
      await stopRuntimeInstanceDaemon(root, userRoot, "runtime-instance-quota-test", env);
      removeTempRepository(root);
    }
  });

  async function stopRuntimeInstanceDaemon(
    root: string,
    userRoot: string,
    daemonId: string,
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    const pid = readDaemonPid(userRoot, daemonId);
    if (pid === null) return;
    const stopped = await runMaybe(root, env, ["daemon", "stop", "--daemon-id", daemonId]);
    assert.equal(stopped.status, 0, `${stopped.stderr}\n${JSON.stringify(stopped.receipt)}`);
    await waitForDaemonProcessExit(pid);
  }

  const DEFAULT_CLI_SYNC_TIMEOUT_MS = 60_000;

  async function run(root: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<Record<string, unknown>> {
    return runRuntimeCli(root, env, args, DEFAULT_CLI_SYNC_TIMEOUT_MS);
  }
  async function runMaybe(
    root: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
    timeoutMs = DEFAULT_CLI_SYNC_TIMEOUT_MS,
  ): Promise<{ readonly status: number | null; readonly receipt: Record<string, unknown>; readonly stderr: string }> {
    return runRuntimeCliMaybe(root, env, args, timeoutMs);
  }

  test("Repository writes commit while an exit callback is still running", { timeout: 300_000 }, async (context) => {
    const fixture = await createRuntimeFixture(context);
    await installIdentities(fixture.parent, fixture.root, fixture.env);
    const { parent, root, env } = fixture;
    const { taskId, executionId } = await seedTask(root, env, "notification-queue");
    await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const notificationStarted = path.join(root, ".notify-hold-started"),
      notificationRelease = path.join(root, ".notify-hold-release"),
      notificationFinished = path.join(root, ".notify-hold-finished");
    const holdNotifier = writeProviderExecutable(
      path.join(parent, "notify-hold"),
      'const fs = require("node:fs"); fs.readFileSync(0, "utf8"); ' +
        'const watcher = fs.watch(".", (_, filename) => { if (filename !== ".notify-hold-release") return; ' +
        'watcher.close(); fs.writeFileSync(".notify-hold-finished", "finished\\n"); }); ' +
        'fs.writeFileSync(".notify-hold-started", "started\\n");\n',
    );
    const queueNotification = await runRuntimeCli(root, env, [
      "agent",
      "run",
      "terra",
      "--prompt",
      "notification queue hold",
      "--cwd",
      ".",
      "--task",
      taskId,
      "--detach",
      "--on-exit",
      holdNotifier,
    ]);
    const queueSettled = await runRuntimeCliMaybe(root, env, [
      "runtime",
      "status",
      String(queueNotification.runtimeSessionId),
      "--wait",
      "--no-stream",
    ]);
    assert.equal(queueSettled.status, 1, "the no-delivery worker settles stopped and its wait exits 1");
    await eventuallyFile(notificationStarted);
    await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
    const revisionBefore = makeTaskEventReader({ repoId: "runtime-cli", rootDir: root }).readHead()?.revision ?? 0,
      queueWrite = await runRuntimeCli(root, env, [
        "task",
        "progress",
        "append",
        taskId,
        "--text",
        "Notification queue remained writable.",
        "--evidence",
        "test:reports/notification-queue.txt:write progressed while callback was active",
      ]),
      revisionAfter = makeTaskEventReader({ repoId: "runtime-cli", rootDir: root }).readHead()?.revision ?? 0;
    assert.ok(revisionAfter > revisionBefore, `${revisionBefore} -> ${revisionAfter}`);
    assert.equal(
      existsSync(notificationFinished),
      false,
      "the notification must still be executing when the repo write commits",
    );
    writeFileSync(notificationRelease, "release\n");
    const queueNotificationTrace = await eventuallyNotification(root, String(queueNotification.dispatchId));
    assert.equal(queueNotificationTrace.started?.phase, "started");
    assert.equal(queueNotificationTrace.finished?.timedOut, false);
    assert.equal(existsSync(notificationFinished), true);
    context.diagnostic(
      `notification queue concurrency: ${JSON.stringify({ revisionBefore, revisionAfter, writeReceiptRevision: queueWrite.revision, notifierStillRunningAtCommit: true })}`,
    );
  });
});

describe("runtime-instance-auth-cli", () => {
  const cli = path.resolve("packages/cli/src/index.ts");

  // The provider fixture models the real interactive shape: `login` prompts on the terminal and
  // waits for the person to type a token before writing credentials into the isolated CODEX_HOME,
  // `login status` answers readiness from that state root, and `exec` produces provider output.
  // The test only ever types a fixture token through the same relay a human operator would use.
  test("real CLI signs in interactively, refreshes through login, runs real provider work, signs out, and rejects mode mismatches", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-cli-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      binRoot = path.join(parent, "bin"),
      version = "0.0.0-runtime-auth-cli-fixture";
    mkdirSync(root, { recursive: true });
    mkdirSync(binRoot, { recursive: true });
    writeProvider(path.join(binRoot, "codex"), version);
    const home = path.join(parent, "home"),
      env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: undefined,
        PATH: `${binRoot}${path.delimiter}${process.env.PATH ?? ""}`,
        HARNESS_DAEMON_USER_ROOT: userRoot,
        HARNESS_DAEMON_ID: "runtime-auth-cli-test",
      },
      authFile = path.join(userRoot, "runtime-instances", "cli-worker", "home", ".codex", "auth.json");
    await signInProcessPolicyTestUser(userRoot, "owner", ["runtime-auth-cli"], "admin");
    try {
      assert.equal((await run(root, env, ["daemon", "start", "--service"])).ok, true);
      const inventory = await run(root, env, ["runtime", "instance", "list"]),
        installation = (inventory.installations as Array<Record<string, unknown>>).find(
          (row) => row.kindId === "codex" && row.version === `codex ${version}`,
        );
      assert.ok(installation, JSON.stringify(inventory));
      const create = [
          "runtime",
          "instance",
          "create",
          "--id",
          "cli-worker",
          "--name",
          "CLI Worker",
          "--kind",
          "codex",
          "--installation",
          String(installation.installationId),
          "--provider",
          "openai",
          "--model",
          "runtime-test-model",
          "--isolation",
          "enforced",
          "--auth",
        ],
        apiCreate = [
          "runtime",
          "instance",
          "create",
          "--id",
          "cli-keyed",
          "--name",
          "CLI Keyed",
          "--kind",
          "codex",
          "--installation",
          String(installation.installationId),
          "--provider",
          "openai",
          "--model",
          "runtime-test-model",
          "--auth",
        ];
      await run(root, env, [...create, "subscription"]);
      await run(root, env, [...apiCreate, "api-key", "--credential-ref", "keychain:harness/cli-keyed"]);
      await run(root, env, [
        "init",
        "--repo-id",
        "runtime-auth-cli",
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      const blocked = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "too early",
        "--no-stream",
      ]);
      assert.notEqual(blocked.status, 0, JSON.stringify(blocked));
      assert.equal((blocked.receipt.error as Record<string, unknown>).code, "runtime_subscription_required");
      const login = await runInteractive(
        root,
        env,
        ["runtime", "instance", "login", "cli-worker"],
        "first-operator-token\n",
      );
      assert.equal(login.status, 0, login.stderr);
      assert.equal((login.receipt as Record<string, unknown>).exitCode, 0);
      assert.match(String((login.receipt as Record<string, unknown>).sessionId), /^terminal_/u);
      assert.match(login.stderr, /Paste the operator sign-in token:[\s\S]*Signed in as first-operator-token\./u);
      assert.equal(JSON.stringify(login.receipt).includes("first-operator-token"), false);
      assert.equal(JSON.parse(readFileSync(authFile, "utf8")).token, "first-operator-token");
      const first = await run(root, env, ["runtime", "run", "cli-worker", "--prompt", "hello provider", "--no-stream"]);
      assert.equal((first.result as Record<string, unknown>).text, "final:hello provider");
      const refreshed = await runInteractive(
        root,
        env,
        ["runtime", "instance", "login", "cli-worker", "--idempotency-key", "login-refresh-once"],
        "second-operator-token\n",
      );
      assert.equal(refreshed.status, 0, refreshed.stderr);
      assert.equal(JSON.parse(readFileSync(authFile, "utf8")).token, "second-operator-token");
      const second = await run(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "after login refresh",
        "--no-stream",
      ]);
      assert.equal((second.result as Record<string, unknown>).text, "final:after login refresh");
      const mismatch = await runMaybe(root, env, ["runtime", "instance", "login", "cli-keyed"]);
      assert.notEqual(mismatch.status, 0);
      assert.equal((mismatch.receipt.error as Record<string, unknown>).code, "runtime_auth_mode_mismatch");
      const logout = await runInteractive(root, env, ["runtime", "instance", "logout", "cli-worker"], "");
      assert.equal(logout.status, 0, logout.stderr);
      assert.equal((logout.receipt as Record<string, unknown>).exitCode, 0);
      assert.match(logout.stderr, /Signed out\./u);
      const blockedAgain = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "after logout",
        "--no-stream",
      ]);
      assert.notEqual(blockedAgain.status, 0);
      assert.equal((blockedAgain.receipt.error as Record<string, unknown>).code, "runtime_subscription_required");
      for (const receipt of [
        await run(root, env, ["runtime", "instance", "list"]),
        await run(root, env, ["runtime", "instance", "show", "cli-worker"]),
      ])
        assert.equal(JSON.stringify(receipt).includes("operator-token"), false);
    } finally {
      await runMaybe(root, env, ["daemon", "stop"]);
      removeTempRepository(parent);
    }
  });

  async function runInteractive(
    root: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
    input: string,
  ): Promise<{ readonly status: number | null; readonly receipt: Record<string, unknown>; readonly stderr: string }> {
    const child = spawn(process.execPath, [cli, "--root", root, "--json", ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    if (input) child.stdin.write(input);
    const [status] = await new Promise<[number | null]>((resolve) => child.once("close", (code) => resolve([code])));
    return { status, receipt: stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {}, stderr };
  }
  const DEFAULT_CLI_SYNC_TIMEOUT_MS = 60_000;

  async function run(root: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<Record<string, unknown>> {
    return runRuntimeCli(root, env, args, DEFAULT_CLI_SYNC_TIMEOUT_MS);
  }
  async function runMaybe(
    root: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
    timeoutMs = DEFAULT_CLI_SYNC_TIMEOUT_MS,
  ): Promise<{ readonly status: number | null; readonly receipt: Record<string, unknown>; readonly stderr: string }> {
    return runRuntimeCliMaybe(root, env, args, timeoutMs);
  }
  function writeProvider(target: string, version: string): void {
    writeProviderExecutable(
      target,
      `const fs = require("node:fs");\nconst args = process.argv.slice(2);\nconst authFile = (process.env.CODEX_HOME ?? "") + "/auth.json";\nif (args[0] === "--version") { console.log("codex ${version}"); process.exit(0); }\nif (args[0] === "login" && args[1] === "status") process.exit(fs.existsSync(authFile) ? 0 : 1);\nif (args[0] === "app-server") process.exit(0);\nif (args[0] === "logout") { if (fs.existsSync(authFile)) fs.unlinkSync(authFile); console.log("Signed out."); process.exit(0); }\nif (args[0] === "login") { console.log("Paste the operator sign-in token:"); let buffer = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (chunk) => { buffer += chunk; if (!buffer.includes("\\n")) return; const token = buffer.trim(); fs.mkdirSync(process.env.CODEX_HOME ?? "", { recursive: true }); fs.writeFileSync(authFile, JSON.stringify({ token })); console.log("Signed in as " + token + "."); process.exit(0); }); process.stdin.resume(); return; }\nconst prompt = fs.readFileSync(0, "utf8");\nconst session = "provider-cli-session";\nconsole.log(JSON.stringify({ type: "thread.started", thread_id: session }));\nconsole.log(JSON.stringify({ type: "item.completed", item: { id: "live", type: "agent_message", text: "live:" + prompt } }));\nconsole.log(JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", changes: [{ path: "result.txt", kind: "add" }], status: "completed" } }));\nconsole.log(JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: "final:" + prompt } }));\nconsole.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));\n`,
    );
  }

  test(
    "Missing and nonzero callbacks preserve runtime outcome and redact callback environment",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      await installIdentities(fixture.parent, fixture.root, fixture.env);
      const { parent, root, env } = fixture;
      const { taskId, executionId, artifactRoot } = await seedTask(root, env, "notification-failure");
      await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const nonzeroTrace = path.join(root, ".notify-nonzero.json");
      const nonzeroNotifier = writeProviderExecutable(
        path.join(parent, "notify-nonzero"),
        `const fs = require("node:fs"), payload = JSON.parse(fs.readFileSync(0, "utf8")); fs.writeFileSync(".notify-nonzero.json", JSON.stringify({ cwd: process.cwd(), environment: process.env, payload })); process.exit(23);\n`,
      );
      const invalidOnExit = await runRuntimeCliMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "invalid callback",
        "--on-exit",
        nonzeroNotifier,
      ]);
      assert.equal(invalidOnExit.status, 2);
      assert.equal(invalidOnExit.receipt.code, "invalid_field");
      assert.equal((invalidOnExit.receipt.diagnostic as Record<string, unknown>).kind, "validation");
      await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const controlNotification = await runRuntimeCli(root, env, [
          "agent",
          "run",
          "terra",
          "--prompt",
          "notification control",
          "--cwd",
          ".",
          "--task",
          taskId,
          ...(await recoverLatest(root, env, taskId)),
          "--detach",
        ]),
        controlNotificationWait = await runRuntimeCliMaybe(root, env, [
          "runtime",
          "status",
          String(controlNotification.runtimeSessionId),
          "--wait",
          "--no-stream",
        ]),
        controlInvariant = await runtimeInvariantEvidence(
          root,
          artifactRoot,
          controlNotification,
          controlNotificationWait.receipt,
        );
      assert.equal(controlNotificationWait.status, 1, "a stopped-settled wait must not exit 0");
      await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const missingNotifier = path.join(parent, "missing-notifier"),
        missingNotification = await runRuntimeCli(root, env, [
          "agent",
          "run",
          "terra",
          "--prompt",
          "notification missing",
          "--cwd",
          ".",
          "--task",
          taskId,
          ...(await recoverLatest(root, env, taskId)),
          "--detach",
          "--on-exit",
          missingNotifier,
        ]),
        missingNotificationWait = await runRuntimeCliMaybe(root, env, [
          "runtime",
          "status",
          String(missingNotification.runtimeSessionId),
          "--wait",
          "--no-stream",
        ]),
        missingTrace = await eventuallyNotification(root, String(missingNotification.dispatchId)),
        missingInvariant = await runtimeInvariantEvidence(
          root,
          artifactRoot,
          missingNotification,
          missingNotificationWait.receipt,
        );
      await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const nonzeroNotification = await runRuntimeCli(root, env, [
          "agent",
          "run",
          "terra",
          "--prompt",
          "notification nonzero",
          "--cwd",
          ".",
          "--task",
          taskId,
          ...(await recoverLatest(root, env, taskId)),
          "--detach",
          "--on-exit",
          nonzeroNotifier,
        ]),
        nonzeroNotificationWait = await runRuntimeCliMaybe(root, env, [
          "runtime",
          "status",
          String(nonzeroNotification.runtimeSessionId),
          "--wait",
          "--no-stream",
        ]),
        nonzeroNotificationTrace = await eventuallyNotification(root, String(nonzeroNotification.dispatchId)),
        nonzeroInvariant = await runtimeInvariantEvidence(
          root,
          artifactRoot,
          nonzeroNotification,
          nonzeroNotificationWait.receipt,
        ),
        callbackObservation = JSON.parse(readFileSync(nonzeroTrace, "utf8")) as Record<string, unknown>,
        callbackEnvironment = callbackObservation.environment as Record<string, unknown>,
        callbackPayload = callbackObservation.payload as Record<string, unknown>;
      assert.deepEqual(missingInvariant, controlInvariant);
      assert.deepEqual(nonzeroInvariant, controlInvariant);
      assert.deepEqual(
        missingTrace.finished && {
          started: missingTrace.finished.started,
          exitCode: missingTrace.finished.exitCode,
          timedOut: missingTrace.finished.timedOut,
          errorCode: missingTrace.finished.errorCode,
        },
        { started: false, exitCode: null, timedOut: false, errorCode: "ENOENT" },
      );
      assert.deepEqual(
        nonzeroNotificationTrace.finished && {
          started: nonzeroNotificationTrace.finished.started,
          exitCode: nonzeroNotificationTrace.finished.exitCode,
          timedOut: nonzeroNotificationTrace.finished.timedOut,
        },
        { started: true, exitCode: 23, timedOut: false },
      );
      assert.equal(callbackObservation.cwd, realpathSync(root));
      assert.equal(callbackEnvironment.OPENAI_API_KEY, undefined);
      assert.equal(callbackEnvironment.HARNESS_NOTIFY_TEST_SECRET, undefined);
      assert.deepEqual(callbackPayload, {
        schema: "runtime-session-exited/v1",
        runtimeSessionId: nonzeroNotification.runtimeSessionId,
        outcome: "stopped",
        exitCode: 0,
      });
      assert.doesNotMatch(JSON.stringify(callbackPayload), /notification nonzero|final:|credential|token|api.?key/iu);
      const missingArchive = JSON.parse(
          await readPublishedDispatch(
            path.join(artifactRoot, "dispatches", `${String(missingNotification.dispatchId)}.json`),
          ),
        ) as Record<string, unknown>,
        nonzeroArchive = JSON.parse(
          await readPublishedDispatch(
            path.join(artifactRoot, "dispatches", `${String(nonzeroNotification.dispatchId)}.json`),
          ),
        ) as Record<string, unknown>;
      assert.equal(missingArchive.onExitCommand, missingNotifier);
      assert.equal(nonzeroArchive.onExitCommand, nonzeroNotifier);
      context.diagnostic(
        `failed notification trace: ${JSON.stringify({ missing: missingTrace.finished, nonzero: nonzeroNotificationTrace.finished, invariant: nonzeroInvariant })}`,
      );
    },
  );
});

describe("runtime-relay-read-cli", () => {
  const {
    assert,
    cliEnv,
    localUserDaemonEndpoint,
    mkdirSync,
    mkdtempSync,
    path,
    realpathSync,
    registerDaemonRepo,
    rmSync,
    runInProcess: run,
    seedSettingsEvent,
    tmpdir,
    writeFileSync,
  } = shared;

  const posixRelaySkip =
    process.platform === "win32" ? "requires POSIX per-dispatch Unix-domain relay socket semantics" : undefined;

  interface RelayFixture {
    readonly parent: string;
    readonly root: string;
    readonly userRoot: string;
    readonly repoId: string;
    readonly env: NodeJS.ProcessEnv;
    readonly relay: ReturnType<typeof createRuntimeCallbackRelay>;
  }

  interface CliResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
  }

  // A sealed runtime receives the daemon route from its dispatcher: the relay endpoint, the repo id
  // and the canonical root are already bound to that dispatch. The host registry that names them
  // lives outside the runtime sandbox, so a read-only command must not need it.
  async function relayFixture(): Promise<RelayFixture> {
    const fixture = shared.setup(),
      repoId = "relay-read",
      dispatchId = `dispatch_${randomBytes(12).toString("hex")}`,
      canonicalRoot = realpathSync.native(fixture.root),
      endpoint = localUserDaemonEndpoint(fixture.userRoot, "default"),
      relayPath = runtimeRelayPath(dispatchId),
      workerHome = path.join(fixture.parent, "worker", "home"),
      sealedUserRoot = path.join(fixture.parent, "sealed-user");
    seedSettingsEvent({ rootDir: fixture.root, repoId });
    registerDaemonRepo({
      canonicalRoot: fixture.root,
      repoId,
      userRoot: fixture.userRoot,
      createConvenienceLinks: false,
    });
    assert.equal((await run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
    mkdirSync(workerHome, { recursive: true });
    // The injected user root exists but its registry cannot be read: registry.json is a directory, so
    // every read fails the same way a sandbox-denied host path does, for any test uid.
    mkdirSync(path.join(sealedUserRoot, "registry.json"), { recursive: true });
    const relay = createRuntimeCallbackRelay({
      dispatchId,
      route: { userRoot: fixture.userRoot, daemonId: "default", endpoint },
      relayPath,
    });
    await relay.start();
    const {
        HARNESS_DAEMON_USER_ROOT: _userRoot,
        HARNESS_DAEMON_RELAY: _relay,
        ...base
      } = cliEnv(fixture.root, fixture.userRoot),
      env = {
        ...base,
        HOME: workerHome,
        HARNESS_ACTOR: "agent:runtime-session:relay-read",
        HARNESS_TASK_BOUND: "1",
        HARNESS_DAEMON_USER_ROOT: sealedUserRoot,
        HARNESS_DAEMON_ENDPOINT: relayPath,
        HARNESS_DAEMON_RELAY: "1",
        HARNESS_CANONICAL_ROOT: canonicalRoot,
        HARNESS_DAEMON_REPO_ID: repoId,
        HARNESS_DAEMON_ID: "default",
      };
    return { ...fixture, repoId, env, relay };
  }

  // The relay socket is served by this test process, so the CLI runs asynchronously on the event
  // loop (never blocking with spawnSync) via the in-process CLI entrypoint.
  async function runCli(root: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
    return runCliInProcessWithOptions({
      argv: ["--root", root, "--json", ...args],
      env,
      replaceEnv: true,
    });
  }

  interface FakeDaemon {
    readonly path: string;
    readonly methods: string[];
    close: () => Promise<void>;
  }

  // A minimal JSON-RPC peer that answers hello and records every method it was asked for. Two of them
  // per test tell the fixed relay apart from the implicit user socket: only the relay may be used.
  async function startFakeDaemon(socketPath: string): Promise<FakeDaemon> {
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    rmSync(socketPath, { force: true });
    const methods: string[] = [],
      sockets = new Set<net.Socket>(),
      server = net.createServer((client) => {
        sockets.add(client);
        client.setEncoding("utf8");
        let remainder = "";
        client.on("data", (chunk: string) => {
          remainder += chunk;
          for (let newline = remainder.indexOf("\n"); newline >= 0; newline = remainder.indexOf("\n")) {
            const frame = remainder.slice(0, newline);
            remainder = remainder.slice(newline + 1);
            if (!frame.trim()) continue;
            const request = JSON.parse(frame) as { readonly id?: number; readonly method?: string };
            methods.push(request.method ?? "");
            const result =
              request.method === "protocol.hello"
                ? {
                    ok: true,
                    protocolVersion: currentDaemonProtocolVersion,
                    methods: ["repo.task.read"],
                    build: { commit: null },
                  }
                : { ok: true, command: "task-list", outcome: "applied", opId: "read:relay-fleet" };
            client.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
          }
        });
        client.on("error", () => client.destroy());
        client.on("close", () => sockets.delete(client));
      });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return {
      path: socketPath,
      methods,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(socketPath, { force: true });
      },
    };
  }

  function fleetWorkspace(): { readonly root: string; readonly userRoot: string } {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-relay-fleet-"))),
      userRoot = path.join(root, "sealed-user");
    // The node declares a remote-edge fleet config under userRoot; the host registry is unreadable.
    writeFleetEdgeConfig(userRoot, "relay-fleet", {
      repoId: "relay-fleet",
      host: "center.invalid",
      port: 7443,
      caPath: "/fleet/ca.pem",
      nodeId: "edge-one",
      credential: "machine-secret",
      viewRoot: path.join(root, "view"),
      quotaBytes: 64 * 1024 * 1024,
    });
    mkdirSync(path.join(userRoot, "registry.json"), { recursive: true });
    return { root, userRoot };
  }

  function fleetEnv(input: {
    readonly root: string;
    readonly userRoot: string;
    readonly relayPath: string;
  }): NodeJS.ProcessEnv {
    const {
      HARNESS_DAEMON_USER_ROOT: _userRoot,
      HARNESS_DAEMON_RELAY: _relay,
      ...base
    } = cliEnv(input.root, input.userRoot);
    return {
      ...base,
      HARNESS_ACTOR: "agent:runtime-session:relay-fleet",
      HARNESS_TASK_BOUND: "1",
      HARNESS_DAEMON_USER_ROOT: input.userRoot,
      HARNESS_DAEMON_ENDPOINT: input.relayPath,
      HARNESS_DAEMON_RELAY: "1",
      HARNESS_CANONICAL_ROOT: input.root,
      HARNESS_DAEMON_REPO_ID: "relay-fleet",
      HARNESS_DAEMON_ID: "default",
    };
  }

  function restoreTemp(previousTemp: string | undefined): void {
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
  }

  function usePortableTempDirectory(): void {
    process.env.TMPDIR = process.platform === "win32" ? tmpdir() : "/tmp";
  }

  function runtimeRelayPath(dispatchId = `dispatch_${randomBytes(12).toString("hex")}`): string {
    return path.join(perUserSocketRoot(), `r-${dispatchId.slice("dispatch_".length)}.sock`);
  }

  describe("host-backed runtime callback relay routes", { skip: posixRelaySkip }, () => {
    let hostRelayPromise: Promise<RelayFixture> | null = null;
    const hostRelayFixture = (): Promise<RelayFixture> => {
      hostRelayPromise ??= relayFixture();
      return hostRelayPromise;
    };
    after(async () => {
      if (!hostRelayPromise) return;
      const fixture = await hostRelayPromise;
      await fixture.relay.stop();
      shared.stop(fixture.root, fixture.userRoot);
      removeTempRepository(fixture.parent);
    });

    test("read-only CLI commands route through the runtime callback relay without reading the host registry", async () => {
      const previousTemp = process.env.TMPDIR;
      usePortableTempDirectory();
      const fixture = await hostRelayFixture();
      try {
        const listed = await runCli(fixture.root, ["task", "list"], fixture.env);
        assert.equal(listed.status, 0, `${listed.stderr}\n${listed.stdout}`);
        assert.equal((JSON.parse(listed.stdout) as { readonly outcome?: string }).outcome, "applied");

        const settings = await runCli(fixture.root, ["settings", "read"], fixture.env);
        assert.equal(settings.status, 0, `${settings.stderr}\n${settings.stdout}`);
        const settingsReceipt = JSON.parse(settings.stdout) as { readonly settings?: { readonly locale?: string } };
        assert.equal(settingsReceipt.settings?.locale, "en-US");
      } finally {
        restoreTemp(previousTemp);
      }
    });

    test("a relay route missing its repo id is refused as a route error instead of daemon_unavailable", async () => {
      const previousTemp = process.env.TMPDIR;
      usePortableTempDirectory();
      const fixture = await hostRelayFixture();
      try {
        const { HARNESS_DAEMON_REPO_ID: _repoId, ...missingRepo } = fixture.env;
        const refused = await runCli(fixture.root, ["task", "list"], missingRepo);
        assert.notEqual(refused.status, 0, `${refused.stderr}\n${refused.stdout}`);
        const receipt = JSON.parse(refused.stdout) as {
          readonly error?: { readonly code?: string };
          readonly outcome?: string;
          readonly diagnostic?: { readonly expectation?: string };
        };
        assert.equal(receipt.error?.code, "daemon_target_conflict");
        assert.equal(receipt.outcome, "op_rejected");
        assert.match(String(receipt.diagnostic?.expectation), /Relay daemon route rejected: HARNESS_DAEMON_REPO_ID/u);
        // The rejected route never falls back to the host socket: the command produced a receipt
        // instead of reaching the daemon that owns the sealed user root.
        assert.doesNotMatch(refused.stdout + refused.stderr, /daemon_unavailable/u);
      } finally {
        restoreTemp(previousTemp);
      }
    });
  });

  test(
    "a relayed remote-edge fleet command forwards through the fixed relay, never the user socket",
    { skip: posixRelaySkip },
    async () => {
      const previousTemp = process.env.TMPDIR;
      usePortableTempDirectory();
      const { root, userRoot } = fleetWorkspace(),
        relay = await startFakeDaemon(runtimeRelayPath()),
        rawSocket = await startFakeDaemon(localUserDaemonEndpoint(userRoot, "default"));
      try {
        const result = await runCli(root, ["task", "list"], { ...fleetEnv({ root, userRoot, relayPath: relay.path }) });
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
        assert.equal((JSON.parse(result.stdout) as { readonly outcome?: string }).outcome, "applied");
        assert.deepEqual(
          relay.methods,
          ["protocol.hello", "repo.task.read"],
          "the fleet payload must cross the injected relay",
        );
        assert.deepEqual(rawSocket.methods, [], "the implicit user socket must not be opened");
      } finally {
        await relay.close();
        await rawSocket.close();
        removeTempRepository(root);
        restoreTemp(previousTemp);
      }
    },
  );

  test(
    "a relayed remote-edge fleet command missing its endpoint is refused before any socket",
    { skip: posixRelaySkip },
    async () => {
      const previousTemp = process.env.TMPDIR;
      usePortableTempDirectory();
      const { root, userRoot } = fleetWorkspace(),
        relay = await startFakeDaemon(runtimeRelayPath()),
        rawSocket = await startFakeDaemon(localUserDaemonEndpoint(userRoot, "default"));
      try {
        const { HARNESS_DAEMON_ENDPOINT: _endpoint, ...noEndpoint } = fleetEnv({
          root,
          userRoot,
          relayPath: relay.path,
        });
        const refused = await runCli(root, ["task", "list"], noEndpoint);
        assert.notEqual(refused.status, 0, `${refused.stderr}\n${refused.stdout}`);
        const receipt = JSON.parse(refused.stdout) as {
          readonly error?: { readonly code?: string };
          readonly diagnostic?: { readonly expectation?: string };
        };
        assert.equal(receipt.error?.code, "daemon_target_conflict");
        assert.match(String(receipt.diagnostic?.expectation), /HARNESS_DAEMON_ENDPOINT is not set/u);
        assert.deepEqual(relay.methods, [], "no relay request without an injected endpoint");
        assert.deepEqual(rawSocket.methods, [], "no fallback to the implicit user socket");
      } finally {
        await relay.close();
        await rawSocket.close();
        removeTempRepository(root);
        restoreTemp(previousTemp);
      }
    },
  );

  test(
    "a relayed remote-edge fleet command cannot override the dispatched repo",
    { skip: posixRelaySkip },
    async () => {
      const previousTemp = process.env.TMPDIR;
      usePortableTempDirectory();
      const { root, userRoot } = fleetWorkspace(),
        relay = await startFakeDaemon(runtimeRelayPath()),
        rawSocket = await startFakeDaemon(localUserDaemonEndpoint(userRoot, "default"));
      try {
        const refused = await runCli(
          root,
          ["--repo", "another-repo", "task", "list"],
          fleetEnv({ root, userRoot, relayPath: relay.path }),
        );
        assert.notEqual(refused.status, 0, `${refused.stderr}\n${refused.stdout}`);
        const receipt = JSON.parse(refused.stdout) as {
          readonly error?: { readonly code?: string };
          readonly diagnostic?: { readonly expectation?: string };
        };
        assert.equal(receipt.error?.code, "daemon_target_conflict");
        assert.match(String(receipt.diagnostic?.expectation), /does not match the dispatched repo/u);
        assert.deepEqual(relay.methods, [], "a rejected scope must not reach the relay");
        assert.deepEqual(rawSocket.methods, [], "a rejected scope must not reach the user socket");
      } finally {
        await relay.close();
        await rawSocket.close();
        removeTempRepository(root);
        restoreTemp(previousTemp);
      }
    },
  );

  test("an unreadable registry reports a registry failure, not daemon_unavailable", async () => {
    const previousTemp = process.env.TMPDIR;
    usePortableTempDirectory();
    const parent = mkdtempSync(path.join(tmpdir(), "ha-relay-unreadable-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      workerHome = path.join(parent, "worker", "home"),
      sealedUserRoot = path.join(parent, "sealed-user");
    mkdirSync(root, { recursive: true });
    mkdirSync(workerHome, { recursive: true });
    mkdirSync(path.join(sealedUserRoot, "registry.json"), { recursive: true });
    const { HARNESS_DAEMON_USER_ROOT: _userRoot, HARNESS_DAEMON_RELAY: _relay, ...base } = cliEnv(root, userRoot),
      directEnv: NodeJS.ProcessEnv = {
        ...base,
        HOME: workerHome,
        HARNESS_ACTOR: "agent:runtime-session:relay-read",
        HARNESS_TASK_BOUND: "1",
        HARNESS_DAEMON_USER_ROOT: sealedUserRoot,
        HARNESS_CANONICAL_ROOT: realpathSync.native(root),
        HARNESS_DAEMON_REPO_ID: "relay-read",
        HARNESS_DAEMON_ID: "default",
      };
    try {
      const refused = await runCli(root, ["task", "list"], directEnv);
      assert.notEqual(refused.status, 0, `${refused.stderr}\n${refused.stdout}`);
      const receipt = JSON.parse(refused.stdout) as {
        readonly error?: { readonly code?: string };
        readonly diagnostic?: { readonly expectation?: string };
      };
      assert.equal(receipt.error?.code, "daemon_registry_unreadable");
      assert.match(String(receipt.diagnostic?.expectation), /local daemon registry could not be read/u);
      assert.doesNotMatch(refused.stdout + refused.stderr, /daemon_unavailable/u);
    } finally {
      removeTempRepository(parent);
      restoreTemp(previousTemp);
    }
  });

  test(
    "A detached runtime worker survives daemon restart and remains cancellable",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      const { root, env } = fixture;
      const restartDetached = await runRuntimeCli(root, env, [
          "runtime",
          "run",
          "cli-worker",
          "--prompt",
          "hold",
          "--detach",
        ]),
        restartSessionId = String(restartDetached.runtimeSessionId),
        restartDispatchId = String(restartDetached.dispatchId),
        liveBeforeRestart = await eventuallyRuntimeStatus(root, env, restartSessionId, "live"),
        workerPid = Number(
          readDispatchRecords(root, restartDispatchId).find((record) => record.kind === "process_started")?.pid,
        ),
        daemonBeforeRestart = await runRuntimeCli(root, env, ["daemon", "status"]),
        stoppedForRestart = await runRuntimeCli(root, env, ["daemon", "stop", "--force"]);
      assert.equal(liveBeforeRestart.session.liveness, "live");
      assert.equal(
        processAlive(workerPid),
        true,
        `runtime worker ${String(workerPid)} must be live before daemon restart`,
      );
      assert.equal(stoppedForRestart.forced, true, JSON.stringify(stoppedForRestart));
      assert.equal(
        processAlive(workerPid),
        true,
        `runtime worker ${String(workerPid)} must survive daemon stop --force`,
      );
      assert.equal((await runRuntimeCli(root, env, ["daemon", "start", "--service"])).ok, true);
      const liveAfterRestart = await eventuallyRuntimeStatus(root, env, restartSessionId, "live"),
        daemonAfterRestart = await runRuntimeCli(root, env, ["daemon", "status"]);
      assert.notEqual(daemonAfterRestart.pid, daemonBeforeRestart.pid, "runtime status must use a restarted daemon");
      assert.equal(liveAfterRestart.session.liveness, "live");
      assert.equal(liveAfterRestart.session.activity.outcome, null);
      assert.equal(processAlive(workerPid), true, `runtime worker ${String(workerPid)} must agree with runtime status`);
      assert.equal((await runRuntimeCli(root, env, ["runtime", "cancel", restartSessionId])).detail, "cancelled");
      context.diagnostic(
        `daemon restart liveness: ${JSON.stringify({
          runtimeSessionId: restartSessionId,
          workerPid,
          daemonBefore: daemonBeforeRestart.pid,
          daemonAfter: daemonAfterRestart.pid,
          before: liveBeforeRestart.session.liveness,
          after: liveAfterRestart.session.liveness,
        })}`,
      );
    },
  );

  test(
    "Read-only dispatch contracts and closed batch and wire payloads are enforced",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      const { root, env } = fixture;
      const { taskId, executionId } = await seedTask(root, env, "validation");
      await runRuntimeCli(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const readOnly = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--permission-mode",
        "read-only",
        "--prompt",
        "read-only",
        "--no-stream",
      ]);
      assert.equal(readOnly.status, 0, `${readOnly.stderr}\n${JSON.stringify(readOnly.receipt)}`);
      assert.equal(readOnly.receipt.outcome, "succeeded");
      const readOnlySpawn = readOnly.receipt.spawn as Record<string, unknown>;
      assert.deepEqual(
        { ledgerAccess: readOnlySpawn.ledgerAccess, reportDelivery: readOnlySpawn.reportDelivery },
        { ledgerAccess: "unavailable", reportDelivery: "stdout" },
      );
      assert.match(
        String((readOnly.receipt.result as Record<string, unknown>).text),
        /Read-only Dispatch Contract[\s\S]*daemon-ledger commands are unavailable[\s\S]*final stdout/u,
      );
      const noAction = await runMaybe(root, env, [
        "runtime",
        "run",
        "cli-worker",
        "--prompt",
        "no-action",
        "--no-stream",
      ]);
      assert.equal(noAction.status, 0, `${noAction.stderr}\n${JSON.stringify(noAction.receipt)}`);
      assert.equal(noAction.receipt.outcome, "succeeded");
      writeFileSync(
        path.join(root, "batch-unknown-declaration.json"),
        JSON.stringify({
          schema: "runtime-batch/v1",
          maxConcurrency: 1,
          dispatches: [{ instance: "cli-worker", prompt: "unused" }],
          permissionMode: "read-only",
        }),
      );
      const unknownDeclaration = await runMaybe(root, env, ["runtime", "batch", "batch-unknown-declaration.json"]);
      assert.equal(unknownDeclaration.status, 1);
      assert.equal(unknownDeclaration.receipt.code, "batch_file_invalid");
      assert.equal((unknownDeclaration.receipt.diagnostic as Record<string, unknown>).kind, "validation");
      writeFileSync(
        path.join(root, "batch-unknown-dispatch.json"),
        JSON.stringify({
          schema: "runtime-batch/v1",
          maxConcurrency: 1,
          dispatches: [{ instance: "cli-worker", prompt: "unused", permissionMode: "read-only" }],
        }),
      );
      const unknownDispatch = await runMaybe(root, env, ["runtime", "batch", "batch-unknown-dispatch.json"]);
      assert.equal(unknownDispatch.status, 1);
      assert.equal(unknownDispatch.receipt.code, "batch_file_invalid");
      assert.equal((unknownDispatch.receipt.diagnostic as Record<string, unknown>).kind, "validation");
      const unknownSpawn = await runCommandThroughDaemon(
        {
          rootDir: safePath(root),
          repoId: "runtime-cli",
          json: true,
          method: "repo.agentRuntime.spawn",
          action: {
            kind: "runtime-run",
            runtimeInstanceId: "cli-worker",
            cwd: { scope: "repo-root" },
            prompt: "unused",
            taskId: null,
            permission_mode: "read-only",
          } as never,
        },
        undefined,
        { env },
      );
      assert.equal(unknownSpawn.code, "unknown_field");
      const unknownSpawnDiagnostic = unknownSpawn.diagnostic as Record<string, unknown>;
      assert.deepEqual(
        {
          kind: unknownSpawnDiagnostic.kind,
          entity: unknownSpawnDiagnostic.entity,
          field: unknownSpawnDiagnostic.field,
          actual: unknownSpawnDiagnostic.actual,
        },
        {
          kind: "validation",
          entity: "repo.agentRuntime.spawn",
          field: "permission_mode",
          actual: "unknown",
        },
      );
      assert.match(String(unknownSpawnDiagnostic.expectation), /Allowed fields:.*agentId.*permissionMode/u);
      const unknownCancel = await runCommandThroughDaemon(
        {
          rootDir: safePath(root),
          repoId: "runtime-cli",
          json: true,
          method: "repo.agentRuntime.cancel",
          action: { kind: "runtime-cancel", runtimeSessionId: "missing", force: true } as never,
        },
        undefined,
        { env },
      );
      assert.equal(unknownCancel.code, "unknown_field");
      assert.deepEqual(
        {
          kind: (unknownCancel.diagnostic as Record<string, unknown>).kind,
          field: (unknownCancel.diagnostic as Record<string, unknown>).field,
        },
        { kind: "validation", field: "force" },
      );
      const decisionList = await runCommandThroughDaemon(
        {
          rootDir: safePath(root),
          repoId: "runtime-cli",
          json: true,
          method: "repo.task.read",
          action: { kind: "decision-list" },
        },
        undefined,
        { env },
      );
      assert.equal(decisionList.outcome, "applied");
      const unknownRead = await runCommandThroughDaemon(
        {
          rootDir: safePath(root),
          repoId: "runtime-cli",
          json: true,
          method: "repo.task.read",
          action: { kind: "decision-list", permissionMode: "read-only" } as never,
        },
        undefined,
        { env: { ...env, HARNESS_ACTOR: "" } },
      );
      assert.equal(unknownRead.code, "invalid_command");
    },
  );
});
