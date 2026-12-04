// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("attention people returns a stable JSON read through the real CLI and daemon", { timeout: 120_000 }, async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-human-attention-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    personId = "attention-reader",
    repoId = "human-attention",
    daemonId = "human-attention-test",
    realm = await serveKeycloak();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    initIngressRepo(root, process.getuid?.() ?? 0);
    realm.bind(userRoot);
    realm.keycloak.account(personId);
    realm.keycloak.permit(personId, repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
    signInAt(userRoot, personId);
    registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    daemon = await startDaemon({ userRoot, daemonId, runtimeDiscover: () => [], buildSupersessionEnabled: false });
    const cliEnv = {
      ...process.env,
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: daemonId,
      HARNESS_DAEMON_ENDPOINT: localUserDaemonEndpoint(userRoot, daemonId),
    };
    delete cliEnv.HARNESS_DAEMON_RELAY;

    const response = await spawnAttentionCli(
      ["--root", root, "--json", "attention", "people", "--person", personId],
      cliEnv,
    );
    assert.equal(response.status, 0, `${response.stderr}${response.stdout}`);
    const receipt = JSON.parse(response.stdout) as { readonly outcome: string; readonly evidence: string },
      result = JSON.parse(receipt.evidence) as {
        readonly schema: string;
        readonly people: readonly {
          readonly personId: string;
          readonly backlog: Readonly<Record<string, number>>;
          readonly windows: readonly { readonly days: number }[];
        }[];
      };
    assert.equal(receipt.outcome, "applied");
    assert.equal(result.schema, "human-attention/v1");
    assert.equal(result.people[0]?.personId, personId);
    assert.deepEqual(result.people[0]?.backlog, { awaits: 0, peerRequest: 0, adjudicationReview: 0, inbox: 0 });
    assert.deepEqual(
      result.people[0]?.windows.map(({ days }) => days),
      [7, 30],
    );
    assert.equal(result.people[0]?.windows.length, 2);
    console.log(`human-attention sample ${JSON.stringify(result)}`);
  } finally {
    if (daemon && "stop" in daemon) await daemon.stop();
    await realm.close();
    removeTempRepository(parent);
  }
});

function spawnAttentionCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const cli = path.resolve("packages/cli/src/index.ts"),
      child = spawn(process.execPath, [cli, ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        signal: AbortSignal.timeout(60_000),
      });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}
