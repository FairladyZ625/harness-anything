// harness-test-tier: integration
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { waitForArrival } from "../../../tools/fixtures/event-arrival.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { revokeTestPolicyActions, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// The provider stub models an interactive CLI: `login` prompts on the terminal, waits for the
// person to type a token, and only then writes credentials into the isolated CODEX_HOME; the
// readiness probe checks login status and performs a minimal provider request from that same
// state root. No credential ever exists outside the stub's prompted flow and isolated state root.
const stubBody = `const fs = require("node:fs");
const args = process.argv.slice(2);
const authFile = (process.env.CODEX_HOME ?? "") + "/auth.json";
if (args[0] === "login" && args[1] === "status") process.exit(fs.existsSync(authFile) ? 0 : 1);
if (args[0] === "logout") { if (fs.existsSync(authFile)) fs.unlinkSync(authFile); console.log("Signed out."); process.exit(0); }
if (args[0] === "login") {
  console.log("Paste the operator sign-in token:");
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { buffer += chunk; if (!buffer.includes("\\n")) return; const token = buffer.trim(); fs.mkdirSync(process.env.CODEX_HOME ?? "", { recursive: true }); fs.writeFileSync(authFile, JSON.stringify({ token })); console.log("Signed in as " + token + "."); process.exit(0); });
  process.stdin.resume();
  return;
}
if (args[0] === "exec") {
  if (!fs.existsSync(authFile)) {
    console.log(JSON.stringify({ type: "turn.failed", error: { code: "invalid_refresh_token" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ type: "turn.completed" }));
  process.exit(0);
}
process.exit(9);
`;
test("daemon ingress spawns interactive sign-in terminals on the isolated state root", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-ingress-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    executablePath = writeProviderExecutable(path.join(parent, "codex-signin-stub"), stubBody),
    repoId = "runtime-auth-ingress",
    uid = process.getuid?.() ?? 0;
  const frameWaiters = new Set<() => void>();
  const eventually = (check: () => boolean | Promise<boolean>): Promise<void> =>
    waitForArrival(
      async () => ((await check()) ? true : null),
      (arrive) => {
        frameWaiters.add(arrive);
        return () => frameWaiters.delete(arrive);
      },
    );
  const installation: RuntimeInstallationWitness = {
    installationId: "installation-codex-signin",
    kindId: "codex",
    executablePath,
    version: "1.0.0",
    observedAt: "2026-08-19T00:00:00.000Z",
  };
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
  const auth = {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
  } as const;
  const host = await openDaemonHost({
    daemonId: "runtime-auth-ingress",
    userRoot,
    runtimeDiscover: () => [installation],
    runtimeEnv: {
      HOME: path.join(parent, "operator-home"),
      PATH: process.env.PATH ?? "",
      ...(process.platform === "win32"
        ? {
            SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT,
            SYSTEMDRIVE: process.env.SystemDrive ?? process.env.SYSTEMDRIVE,
            COMSPEC: process.env.ComSpec ?? process.env.COMSPEC,
            PATHEXT: process.env.PATHEXT,
          }
        : {}),
    },
  });
  await host.attachmentsSettled();
  const stateRoot = path.join(userRoot, "runtime-instances", "codex-signin"),
    authFile = path.join(stateRoot, "home", ".codex", "auth.json");
  try {
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-signin",
        name: "Codex Sign-in",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        isolationState: "enforced",
        authMode: "subscription",
      },
      auth,
    );
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-keyed",
        name: "Codex Keyed",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "api-key",
        credentialRef: "credential:v1:codex-keyed",
      },
      auth,
    );
    await t.test("before sign-in the readiness probe reports the subscription gap", async () => {
      const shown = await rpc(host, auth, "daemon.runtimeInstance.show", {
        payload: { instanceId: "codex-signin", probe: true },
      });
      assert.deepEqual((shown.instance as Record<string, unknown>).authReadiness, {
        status: "not-ready",
        code: "runtime_subscription_required",
        hint: "Provider subscription authentication is unavailable in this instance state root.",
      });
    });
    await t.test(
      "api-key instances cannot use provider-native sign-in and unknown operations are refused",
      async () => {
        const mismatch = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
          repo: { repoId },
          payload: { instanceId: "codex-keyed", idempotencyKey: "keyed-login-once" },
        });
        assert.equal(mismatch.ok, false);
        assert.equal(mismatch.code, "runtime_auth_mode_mismatch");
        await assert.rejects(
          host.runtimeInstanceAuth(
            repoId,
            "repo.runtimeInstance.auth.reauth",
            { instanceId: "codex-signin", idempotencyKey: "reauth-once" },
            auth,
          ),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "unsupported_command",
        );
      },
    );
    for (const [idempotencyKey, token] of [
      ["login-first-once", "first-operator-token"],
      ["login-refresh-once", "second-operator-token"],
    ] as const) {
      await t.test("login runs the prompted flow on a daemon-owned PTY", async () => {
        const spawned = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
          repo: { repoId },
          payload: { instanceId: "codex-signin", idempotencyKey },
        });
        assert.equal(spawned.ok, true, JSON.stringify(spawned));
        assert.equal(spawned.outcome, "applied");
        assert.match(String(spawned.sessionId), /^terminal_/u);
        assert.equal(spawned.state, "running");
        assert.equal(JSON.stringify(spawned).includes(token), false);
        const replay = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
          repo: { repoId },
          payload: { instanceId: "codex-signin", idempotencyKey },
        });
        assert.equal(replay.sessionId, spawned.sessionId);
        // QUOTA-07: Concurrent login for the same instance with a distinct idempotencyKey is rejected
        // cleanly without invalidating the active terminal's account cut.
        const concurrent = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
          repo: { repoId },
          payload: { instanceId: "codex-signin", idempotencyKey: `${idempotencyKey}-concurrent` },
        });
        assert.equal(concurrent.ok, false);
        assert.equal(concurrent.code, "runtime_auth_in_progress");
        const frames: Record<string, unknown>[] = [],
          attached = await rpcTerminalAttach(host, auth, repoId, String(spawned.sessionId), frames, frameWaiters);
        try {
          await eventually(async () => terminalOutput(frames).includes("Paste the operator sign-in token:"));
          const ack = await rpc(host, auth, "repo.terminal.input", {
            repo: { repoId },
            payload: {
              sessionId: spawned.sessionId,
              daemonGeneration: attached.daemonGeneration,
              clientSeq: 1,
              utf8: `${token}\n`,
            },
          });
          assert.equal(ack.ok, true);
          await eventually(async () => terminalOutput(frames).includes(`Signed in as ${token}.`));
          await eventually(async () => frames.some((frame) => frame.kind === "exit"));
        } finally {
          attached.close();
        }
        assert.equal(JSON.parse(readFileSync(authFile, "utf8")).token, token);
        // QUOTA-07: Immediately after terminal exit (BEFORE any active probe), pure read show/list and health
        // must have settled cleanly (never stuck in runtime_auth_in_progress after an idempotent replay!).
        const pureShow = await rpc(host, auth, "daemon.runtimeInstance.show", {
          payload: { instanceId: "codex-signin" },
        });
        const pureInstance = pureShow.instance as Record<string, unknown>;
        assert.equal(
          (pureInstance.authReadiness as Record<string, unknown>).code,
          "runtime_auth_not_checked",
          `expected pure show after idempotent replay + exit to clear runtime_auth_in_progress, got ${JSON.stringify(pureInstance.authReadiness)}`,
        );
        assert.equal(pureInstance.quota, undefined);
        const pureHealth = pureInstance.providerHealth as Record<string, unknown>;
        assert.equal(pureHealth.cooldownUntil, null);
        assert.equal(pureHealth.quotaExhaustedUntil, null);
        const pureList = await rpc(host, auth, "daemon.runtimeInstance.list", { payload: { all: true } });
        const listedRow = (pureList.instances as Array<Record<string, unknown>>).find(
          (row) => row.instanceId === "codex-signin",
        );
        assert.equal(
          (listedRow?.authReadiness as Record<string, unknown> | undefined)?.code,
          "runtime_auth_not_checked",
        );
        // Replaying the same idempotencyKey AFTER exit must return the exited receipt without re-entering auth_in_progress.
        const postExitReplay = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
          repo: { repoId },
          payload: { instanceId: "codex-signin", idempotencyKey },
        });
        assert.equal(postExitReplay.sessionId, spawned.sessionId);
        const pureShowAfterPostReplay = await rpc(host, auth, "daemon.runtimeInstance.show", {
          payload: { instanceId: "codex-signin" },
        });
        assert.equal(
          ((pureShowAfterPostReplay.instance as Record<string, unknown>).authReadiness as Record<string, unknown>).code,
          "runtime_auth_not_checked",
        );
        const shown = await rpc(host, auth, "daemon.runtimeInstance.show", {
          payload: { instanceId: "codex-signin", probe: true },
        });
        assert.deepEqual((shown.instance as Record<string, unknown>).authReadiness, {
          status: "ready",
          code: null,
          hint: null,
          basis: "metadata",
        });
      });
    }
    await t.test("logout clears the isolated credentials and readiness reverts", async () => {
      const spawned = await rpc(host, auth, "repo.runtimeInstance.auth.logout", {
        repo: { repoId },
        payload: { instanceId: "codex-signin", idempotencyKey: "logout-once" },
      });
      assert.equal(spawned.ok, true, JSON.stringify(spawned));
      const frames: Record<string, unknown>[] = [],
        attached = await rpcTerminalAttach(host, auth, repoId, String(spawned.sessionId), frames, frameWaiters);
      try {
        await eventually(async () => frames.some((frame) => frame.kind === "exit"));
      } finally {
        attached.close();
      }
      assert.equal(terminalOutput(frames).includes("Signed out."), true);
      const shown = await rpc(host, auth, "daemon.runtimeInstance.show", {
        payload: { instanceId: "codex-signin", probe: true },
      });
      assert.equal(
        ((shown.instance as Record<string, unknown>).authReadiness as Record<string, unknown>).code,
        "runtime_subscription_required",
      );
    });
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});
test("denied runtime auth leaves no installation witness or instance state", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-denied-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    executablePath = writeProviderExecutable(path.join(parent, "codex-signin-stub"), stubBody),
    repoId = "runtime-auth-denied",
    uid = process.getuid?.() ?? 0;
  const installation: RuntimeInstallationWitness = {
    installationId: "installation-codex-signin",
    kindId: "codex",
    executablePath,
    version: "1.0.0",
    observedAt: "2026-08-19T00:00:00.000Z",
  };
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  revokeTestPolicyActions("owner", repoId, ["runtime-instance-login", "runtime-instance-logout"]);
  registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
  const auth = {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
  } as const;
  const host = await openDaemonHost({
      daemonId: "runtime-auth-denied",
      userRoot,
      runtimeDiscover: () => [installation],
      runtimeEnv: {
        HOME: path.join(parent, "operator-home"),
        PATH: process.env.PATH ?? "",
        ...(process.platform === "win32"
          ? {
              SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT,
              SYSTEMDRIVE: process.env.SystemDrive ?? process.env.SYSTEMDRIVE,
              COMSPEC: process.env.ComSpec ?? process.env.COMSPEC,
              PATHEXT: process.env.PATHEXT,
            }
          : {}),
      },
    }),
    installationsFile = path.join(userRoot, "runtime-installations.json"),
    stateRoot = path.join(userRoot, "runtime-instances", "codex-denied");
  await host.attachmentsSettled();
  try {
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-denied",
        name: "Codex Denied",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
        isolationState: "operator-environment",
      },
      auth,
    );
    // Instance creation witnesses installations by design; start from the never-recorded state
    // so a denied auth call cannot hide a rewrite behind a pre-existing record.
    rmSync(installationsFile, { force: true });
    assert.equal(existsSync(installationsFile), false);
    assert.equal(existsSync(stateRoot), false);
    for (const [method, idempotencyKey] of [
      ["repo.runtimeInstance.auth.login", "denied-login-once"],
      ["repo.runtimeInstance.auth.logout", "denied-logout-once"],
    ] as const) {
      const denied = await rpc(host, auth, method, {
        repo: { repoId },
        payload: { instanceId: "codex-denied", idempotencyKey },
      });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.code, "authorization_denied");
      assert.equal(existsSync(installationsFile), false, `${method} recorded an installation witness`);
      assert.equal(existsSync(stateRoot), false, `${method} created an instance state root`);
    }
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});
function initIngressRepo(root: string, uid: number): void {
  cloneGoldenGitRepo(root, { variant: "ingress" });
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: runtime-auth-ingress\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  writeFileSync(
    path.join(root, "harness/people.yaml"),
    `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }] }, null, 2)}\n`,
  );
  git(root, "add", "harness");
  git(root, "commit", "-qm", "fixture people");
}
async function rpc(
  host: Awaited<ReturnType<typeof openDaemonHost>>,
  auth: Parameters<Awaited<ReturnType<typeof openDaemonHost>>["run"]>[2],
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: auth,
    emit: async () => undefined,
  });
  try {
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
    });
    const response = await server.handle({ jsonrpc: "2.0", id: 2, method, params });
    assert.ok(response && !Array.isArray(response) && "result" in response);
    return (response as { result: Record<string, unknown> }).result;
  } finally {
    server.close();
  }
}
async function rpcTerminalAttach(
  host: Awaited<ReturnType<typeof openDaemonHost>>,
  auth: Parameters<Awaited<ReturnType<typeof openDaemonHost>>["run"]>[2],
  repoId: string,
  sessionId: string,
  frames: Record<string, unknown>[],
  frameWaiters: Set<() => void>,
): Promise<{ readonly close: () => void; readonly daemonGeneration: number }> {
  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: auth,
    emit: async (_method, params) => {
      frames.push(params);
      for (const wake of frameWaiters) wake();
    },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
  });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.terminal.attach",
    params: { repo: { repoId }, payload: { sessionId, afterSeq: 0 } },
  });
  assert.ok(response && !Array.isArray(response) && "result" in response);
  const initial = response.result as { ok: boolean; daemonGeneration: number };
  assert.equal(initial.ok, true, JSON.stringify(response));
  return { close: server.close, daemonGeneration: initial.daemonGeneration };
}

function terminalOutput(frames: readonly Record<string, unknown>[]): string {
  return frames
    .filter((frame) => frame.kind === "output" && typeof frame.utf8 === "string")
    .map((frame) => frame.utf8)
    .join("");
}
function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "ignore", "ignore"] });
}
