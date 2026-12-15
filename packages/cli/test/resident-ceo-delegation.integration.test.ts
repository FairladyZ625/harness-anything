// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { createJsonRpcProtocolServer, createUnixSocketTransportServer } from "@harness-anything/daemon";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { openResidentCeoDaemonHarness } from "../../daemon/test/fixtures/daemon-pilot-harness.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

test(
  "CLI over the local daemon socket submits, retries, inspects and cancels a single delegation",
  { timeout: 120000 },
  async () => {
    const person = "person_owner";
    const h = await openResidentCeoDaemonHarness({ prefix: "ha-ceo-cli-", repoId: "ceo-cli", initialPersonId: person });
    const socketPath = localUserDaemonEndpoint(h.userRoot, h.repoId);
    const transport = createUnixSocketTransportServer({
      socketPath,
      daemonId: h.repoId,
      createProtocolServer: (authContext, emit) =>
        createJsonRpcProtocolServer({
          host: h.host,
          build: { commit: null },
          authContext,
          emit,
          sessionPrincipal: (method, params) => h.host.sessionPrincipal(authContext, method, params),
        }),
    });
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HARNESS_")));
    const invoke = async (...args: string[]) => {
      const { status, stdout, stderr } = await runCliInProcessWithOptions({
        argv: ["--root", h.rootDir, "--json", "ceo", ...args],
        env: {
          ...env,
          HARNESS_DAEMON_USER_ROOT: h.userRoot,
          HARNESS_DAEMON_ID: h.repoId,
          HARNESS_DAEMON_ENDPOINT: socketPath,
          HARNESS_DAEMON_REPO_ID: h.repoId,
        },
        replaceEnv: true,
        timeoutMs: 30000,
      });
      assert.equal(status, 0, `${stderr}\n${stdout}`);
      const result = JSON.parse(stdout);
      assert.equal(result.ok, true, stdout);
      return result;
    };
    try {
      const ceo = h.ceoFor(await h.signInAuth(person));
      await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 0 });
      await ceo("start");
      await transport.start();
      const args = [
        "--message",
        "review",
        "--caller-id",
        "sender",
        "--caller-kind",
        "service",
        "--idempotency-key",
        "request",
      ];
      const first = await invoke("delegate", ...args);
      assert.equal(first.deduplicated, false);
      const retry = await invoke("chat", ...args);
      assert.equal(retry.deduplicated, true);
      assert.equal(retry.delegationId, first.delegationId);
      const id = first.delegationId;
      const show = await invoke("delegation", "show", id);
      assert.equal(show.delivery.response, first.response);
      const list = await invoke("delegations", "--status", "completed", "--limit", "1");
      assert.equal(list.delegations[0].delegationId, id);
      assert.equal((await invoke("cancel", "--delegation-id", id)).quiescent, true);
      assert.equal((await invoke("stop", "--delegation-id", id)).ceoStillRunning, true);
      assert.equal((await invoke("stop")).profile.status, "stopped");
    } finally {
      await transport.stop();
      await h.close();
    }
  },
);
