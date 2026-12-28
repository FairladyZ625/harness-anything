import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { localUserDaemonEndpoint } from "../../src/daemon-host/client/local-daemon-target.ts";
import { writeFleetEdgeConfig } from "../../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHost } from "../../src/daemon-host/daemon-host.ts";
import { applyFleetMirrorCut } from "../../src/daemon-host/fleet-edge-mirror.ts";
import { listenFleetTls } from "../../src/daemon-host/fleet/center.ts";
import { createJsonRpcProtocolServer } from "../../src/daemon-host/protocol/json-rpc-server.ts";
import type { JsonObject } from "../../src/daemon-host/protocol/json-rpc-types.ts";
import { createUnixSocketTransportServer } from "../../src/daemon-host/transport/unix-socket.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { fleetFixture, git, initRepo, localAuthFixture } from "../fleet-runtime-recovery.fixtures.ts";
import { waitForFleetPublication } from "../fleet-store.fixture.ts";
import { catchUpReplica } from "../replica-catch-up.fixture.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "../repo-settings.fixture.ts";
import { probeSuccessExecutable, writeProviderExecutable } from "./runtime-stub.ts";

export function writeHandoffCodexExecutable(
  filePath: string,
  fixtureNativeId: string,
  phrase: string,
  pauseResumeAt?: string,
): string {
  return writeProviderExecutable(
    filePath,
    `
import { mkdirSync, writeFileSync, readFileSync, globSync } from 'node:fs';
import path from 'node:path';
const id = ${JSON.stringify(fixtureNativeId)}, home = process.env.CODEX_HOME;
if (process.argv.includes('--version')) { console.log('codex-cli 0.159.1'); process.exit(0); }
if (process.argv.includes('login')) { console.log('Logged in using ChatGPT'); process.exit(0); }
for await (const chunk of process.stdin) { /* drain the real prompt */ }
const sessions = path.join(home, 'sessions'), resumed = process.argv.includes('resume');
let message = 'source settled';
if (resumed) {
  if (!process.argv.includes(id)) throw new Error('native identity changed');
  const matches = globSync('**/rollout-*-' + id + '.jsonl', { cwd: sessions });
  if (matches.length !== 1) throw new Error('native rollout unavailable');
  const native = readFileSync(path.join(sessions, matches[0]), 'utf8');
  if (!native.includes(${JSON.stringify(phrase)})) throw new Error('conversation missing');
  const pause = ${JSON.stringify(pauseResumeAt)};
  if (pause) {
    const { watch } = await import('node:fs');
    await new Promise(resolve => {
      const watcher = watch(path.dirname(pause), (_, name) => {
        if (name === path.basename(pause) + '.go') { watcher.close(); resolve(); }
      });
      writeFileSync(pause, String(process.pid));
    });
  }
  message = ${JSON.stringify(phrase)};
} else {
  const directory = path.join(sessions, '2026', '10', '04'); mkdirSync(directory, {recursive:true});
  const records = [
    {type:'session_meta',payload:{id,cli_version:'0.159.1',timestamp:'2026-10-04T00:00:00.000Z'}},
    {type:'response_item',payload:{type:'function_call_output',output:${JSON.stringify(phrase)}}},
    {type:'compacted',payload:{message:${JSON.stringify(phrase)}}}
  ];
  writeFileSync(path.join(directory,'rollout-2026-10-04T00-00-00-' + id + '.jsonl'), records.map(JSON.stringify).join('\\n')+'\\n');
}
for (const row of [{type:'thread.started',thread_id:id},
 {type:'item.completed',item:{id:'answer',type:'agent_message',text:message}},
 {type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}]) console.log(JSON.stringify(row));
`,
  );
}

export async function prepareHandoffFleetPair(
  t: TestContext,
  options: {
    probePrefix: string;
    resolveExecutable: (rootDir: string) => string;
    version?: string;
    model?: string;
    isolationState: "enforced" | "operator-environment";
    tokenContent?: string;
  },
) {
  const probeRoot = mkdtempSync(path.join(tmpdir(), options.probePrefix));
  t.after(() => removeTempRepository(probeRoot));
  const f = await fleetFixture(
    t,
    ["tasks/task-fleet-fleet", "agents"],
    [
      {
        installationId: "handoff-codex",
        kindId: "codex",
        executablePath: probeSuccessExecutable(probeRoot),
        version: "codex-cli 0.159.1",
        observedAt: new Date().toISOString(),
      },
    ],
  );
  const { repoId, taskId } = f.subject;
  const executablePath = options.resolveExecutable(f.root);
  const installation = {
    installationId: "handoff-codex",
    kindId: "codex" as const,
    executablePath,
    version: options.version ?? "codex-cli 0.159.1",
    observedAt: new Date().toISOString(),
  };
  const instance = {
    instanceId: "handoff-codex",
    name: "Handoff Codex",
    kindId: "codex" as const,
    installationId: installation.installationId,
    providerId: "openai",
    models: [options.model ?? "gpt-5.6-sol"],
    authMode: "subscription" as const,
    isolationState: options.isolationState,
    codex: { reasoningEffort: "high" as const },
  };
  const localAuth = localAuthFixture();
  await registerFixtureRuntimeInstance(f.host, repoId, localAuth, instance);
  const packageSource = path.join(f.root, "handoff-agent");
  mkdirSync(packageSource);
  writeFileSync(
    path.join(packageSource, "agent.json"),
    JSON.stringify({
      schema: "agent-declaration/v1",
      id: "handoff-worker",
      name: "Handoff Worker",
      instructions: "Continue the same task.",
      runtimes: [{ type: "codex" }],
      role: "worker",
    }),
  );
  // Agent declarations do not bind credentials or an installation; both nodes resolve their own instance.
  const installed = await f.host.run(
    repoId,
    { kind: "agent-install", packageSource, expectedVersion: 0, idempotencyKey: "handoff-agent" },
    localAuth,
  );
  assert.equal(installed.outcome, "applied", JSON.stringify(installed));
  await waitForFleetPublication(f.host, repoId, installed.opId, localAuth);
  const center = await f.hold(
    listenFleetTls({
      host: f.host,
      ...f.writerOptions,
      stateRoot: f.stateRoot,
      key: f.key,
      cert: f.cert,
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      authenticate: (_node, credential) => credential === "machine-secret",
      nodeOwner: f.owners.nodeOwner,
      verifyHuman: f.owners.verifyHuman,
    }),
  );
  const remote = path.join(f.root, "code.git");
  git(f.root, "init", "--bare", "-q", "--initial-branch=main", remote);
  const sourceRoot = path.join(f.root, "source");
  mkdirSync(path.join(sourceRoot, "harness"), { recursive: true });
  initRepo(sourceRoot);
  git(sourceRoot, "branch", "-M", "main");
  writeFileSync(
    path.join(sourceRoot, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: handoff\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  if (options.tokenContent !== undefined) {
    writeFileSync(path.join(sourceRoot, "token.txt"), `${options.tokenContent}\n`);
    git(sourceRoot, "add", "harness", "token.txt");
  } else {
    git(sourceRoot, "add", "harness");
  }
  git(sourceRoot, "commit", "-qm", "test: code baseline");
  git(sourceRoot, "remote", "add", "origin", remote);
  git(sourceRoot, "push", "-qu", "origin", "main");
  const targetRoot = path.join(f.root, "target");
  git(f.root, "clone", "-q", remote, targetRoot);
  git(targetRoot, "config", "user.name", "Handoff Test");
  git(targetRoot, "config", "user.email", "handoff@example.invalid");

  async function openEdgeNode(
    nodeId: string,
    rootDir: string,
    nodeOptions?: { runtimeEnv?: Record<string, string>; withCli?: boolean },
  ) {
    const userRoot = path.join(f.root, `${nodeId}-user`);
    const viewRoot = path.join(f.root, `${nodeId}-view`);
    const catchUp = () =>
      catchUpReplica({
        readAccessToken: async () => `device-token-${nodeId}`,
        port: center.port,
        ca: f.cert,
        nodeId,
        credential: "machine-secret",
        repoId,
        viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
      });
    await catchUp();
    applyFleetMirrorCut(viewRoot, repoId, rootDir, "pull");
    registerBootstrappedDaemonRepo({
      canonicalRoot: rootDir,
      repoId,
      mode: "remote-edge",
      userRoot,
      createConvenienceLinks: false,
    });
    // The edge config before the host opens: the edge daemon owns the resident replica stream.
    const request = {
      host: "127.0.0.1",
      port: center.port,
      caPath: f.certFile,
      nodeId,
      credential: "machine-secret",
      repoId,
      viewRoot,
      quotaBytes: 64 * 1024 * 1024,
      workspaceRoot: rootDir,
    };
    writeFleetEdgeConfig(userRoot, repoId, request);
    f.owners.signIn(userRoot, nodeId, rootDir);
    const host = await openDaemonHost({
      daemonId: nodeId,
      userRoot,
      runtimeDiscover: () => [installation],
      ...(nodeOptions?.runtimeEnv ? { runtimeEnv: nodeOptions.runtimeEnv } : {}),
    });
    f.track(() => host.close());
    await host.attachmentsSettled();
    await host.runtimeInstance("daemon.runtimeInstance.create", instance, localAuth);
    let cli: ((args: string[]) => Promise<Record<string, unknown>>) | undefined;
    if (nodeOptions?.withCli) {
      const transport = createUnixSocketTransportServer({
        daemonId: nodeId,
        socketPath: localUserDaemonEndpoint(userRoot, nodeId),
        createProtocolServer: (authContext, emit, _connectionId, connectionSignal) =>
          createJsonRpcProtocolServer({
            host,
            build: { commit: null },
            authContext: { ...authContext, connectionSignal },
            emit,
          }),
      });
      await transport.start();
      f.track(() => transport.stop());
      cli = async (args: string[]) => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_")));
        const child = spawn(
          process.execPath,
          [path.resolve("packages/cli/src/index.ts"), "--root", rootDir, "--json", ...args],
          {
            env: { ...env, HARNESS_DAEMON_USER_ROOT: userRoot, HARNESS_DAEMON_ID: nodeId },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        f.track(() => child.kill());
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        assert.equal(code, 0, JSON.stringify({ args, stdout, stderr }));
        return JSON.parse(stdout) as Record<string, unknown>;
      };
    }
    return {
      cli,
      userRoot,
      rootDir,
      host,
      run: (
        method: "repo.agentRuntime.spawn" | "repo.agentRuntime.handoff" | "repo.agentRuntime.cancel",
        action: JsonObject,
      ) => catchUp().then(() => host.fleet.edgeRuntime({ ...request, method, action }, localAuth)),
    };
  }

  return {
    f,
    repoId,
    taskId,
    installation,
    instance,
    localAuth,
    sourceRoot,
    targetRoot,
    openEdgeNode,
  };
}
