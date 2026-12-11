// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openDaemonHost, type DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("daemon.gui.system.read, home.read, and control.receipt never invoke sessionPrincipal and reject execution credentials", async () => {
  const sessionPrincipalMethods: string[] = [];
  let systemCalls = 0;
  let homeCalls = 0;
  let controlReceiptCalls = 0;
  const server = createJsonRpcProtocolServer({
    protocolVersion: currentDaemonProtocolVersion,
    authContext: { transportKind: "unix-socket" },
    sessionPrincipal: async (method) => {
      sessionPrincipalMethods.push(method);
      return undefined;
    },
    host: {
      system: () => {
        systemCalls += 1;
        return {
          schema: "gui-system-status/v1",
          ok: true,
          observedAt: "2026-12-11T00:00:00.000Z",
          daemon: { daemonId: "d1", pid: process.pid, startedAt: "2026-12-11T00:00:00.000Z" },
          repos: [],
          invalidRepos: [],
          latestControl: null,
          nodeAutoClaim: { enabled: false, configuration: null, maxConcurrent: 1, allowedAgentIds: [], recent: [] },
        };
      },
      home: async () => {
        homeCalls += 1;
        return {
          schema: "gui-home-overview/v1",
          ok: true,
          observedAt: "2026-12-11T00:00:00.000Z",
          repos: [],
          summary: { totalRepos: 0, activeRepos: 0, waitingCount: 0, runningCount: 0, deliveredCount: 0 },
        };
      },
      controlReceipt: (operationId: string) => {
        controlReceiptCalls += 1;
        return {
          schema: "daemon-control-receipt/v1",
          ok: false,
          outcome: "op_rejected",
          kind: "refresh",
          operationId,
          phase: "failed",
          requestedAt: "2026-12-11T00:00:00.000Z",
          completedAt: "2026-12-11T00:00:00.000Z",
          before: null,
          after: null,
          error: { code: "operation_not_found", hint: "none" },
          authorizationDecision: null,
        };
      },
      read: async () => ({ ok: true, tasks: [], warnings: [] }),
      manageRbac: async () => ({ ok: true }),
    } as unknown as DaemonHost,
  });

  const hello = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion },
  });
  assert.equal((hello as { result?: { ok?: boolean } }).result?.ok, true);

  await server.handle({ jsonrpc: "2.0", id: 2, method: "daemon.gui.system.read", params: {} });
  await server.handle({ jsonrpc: "2.0", id: 3, method: "daemon.gui.home.read", params: {} });
  await server.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "daemon.gui.control.receipt",
    params: { payload: { operationId: "op-1" } },
  });
  assert.equal(systemCalls, 1);
  assert.equal(homeCalls, 1);
  assert.equal(controlReceiptCalls, 1);
  assert.deepEqual(sessionPrincipalMethods, [], "GUI system/home/control-receipt reads must not call sessionPrincipal");

  // Repo-scoped reads and non-session-independent RBAC admin ops still consult sessionPrincipal.
  await server.handle({
    jsonrpc: "2.0",
    id: 5,
    method: "repo.tasks.list",
    params: { repo: { repoId: "alpha" }, payload: {} },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 6,
    method: "daemon.rbac.manage",
    params: { operation: "invite", username: "u", email: "u@example.invalid", displayName: "U", personId: "p1" },
  });
  assert.deepEqual(sessionPrincipalMethods, ["repo.tasks.list", "daemon.rbac.manage"]);

  // Execution credentials must be rejected on GUI system/home/control-receipt reads.
  await server.handle({
    jsonrpc: "2.0",
    id: 7,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion, executionCredential: "exec-cred-1" },
  });
  for (const [id, method, params] of [
    [8, "daemon.gui.system.read", {}],
    [9, "daemon.gui.home.read", {}],
    [10, "daemon.gui.control.receipt", { payload: { operationId: "op-1" } }],
  ] as const) {
    const res = (await server.handle({ jsonrpc: "2.0", id, method, params })) as {
      result?: { ok?: boolean; code?: string };
    };
    assert.equal(res.result?.ok, false, JSON.stringify(res));
    assert.equal(res.result?.code, "execution_credential_rejected", JSON.stringify(res));
  }
});

test("host.sessionPrincipal skips ensureRbacResumed for repo-less GUI reads while gating repo-scoped and RBAC calls", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-no-rbac-stall-"));
  const userRoot = path.join(parent, "user");
  const rootDir = path.join(parent, "repo");
  rosterRepo(rootDir, "alpha");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId: "alpha", userRoot, createConvenienceLinks: false });

  const resumeGate = Promise.withResolvers<void>();
  const host = await openDaemonHost({
    daemonId: "gui-no-rbac-stall",
    userRoot,
    managedRbac: {
      run: async () => ({ ok: true }),
      resume: () => resumeGate.promise,
      stop: async () => ({ ok: true }),
    },
  });
  try {
    await host.attachmentsSettled();

    // Repo-less GUI reads resolve immediately even while managed RBAC resume is blocked.
    assert.equal(await host.sessionPrincipal(auth, "daemon.gui.system.read", {}), undefined);
    assert.equal(await host.sessionPrincipal(auth, "daemon.gui.home.read", {}), undefined);
    assert.equal(
      await host.sessionPrincipal(auth, "daemon.gui.control.receipt", { payload: { operationId: "op-1" } }),
      undefined,
    );

    // Repo-scoped and daemon.rbac.manage calls still wait for managed RBAC resume.
    let repoResolved = false;
    let rbacResolved = false;
    const repoPending = host
      .sessionPrincipal(auth, "repo.tasks.list", { repo: { repoId: "alpha" }, payload: {} })
      .then(() => {
        repoResolved = true;
      });
    const rbacPending = host.sessionPrincipal(auth, "daemon.rbac.manage", { operation: "user-list" }).then(() => {
      rbacResolved = true;
    });
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(repoResolved, false, "repo-scoped sessionPrincipal must still wait on ensureRbacResumed");
    assert.equal(rbacResolved, false, "daemon.rbac.manage sessionPrincipal must still wait on ensureRbacResumed");

    resumeGate.resolve();
    await Promise.all([repoPending, rbacPending]);
    assert.equal(repoResolved, true);
    assert.equal(rbacResolved, true);
  } finally {
    resumeGate.resolve();
    await host.close();
    removeTempRepository(parent);
  }
});
