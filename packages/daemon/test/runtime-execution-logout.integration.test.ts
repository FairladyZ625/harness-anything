// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  type RuntimeSession,
  submissionDigest,
  type TaskProjection,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  createRealizedTaskPlanFixture,
  realizedDecisionBody,
  realizeTaskPlanFixture,
} from "../../../tools/fixtures/task-plan.mjs";
import type { CredentialPort } from "../src/daemon-host/agent-runtime-credential-port.ts";
import { makeAgentRuntimeReadModel } from "../src/daemon-host/agent-runtime-read.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { binding } from "../src/daemon-host/daemon-host-binding.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  openDispatchStream,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import {
  canonicalRoot,
  commandDescriptorForAction,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { cellCodedError } from "../src/daemon-host/repo-cell-errors.ts";
import { openRepoCell } from "../src/daemon-host/repo-cell-open.ts";
import { projectedTaskExists } from "../src/daemon-host/repo-cell-receipts.ts";
import { daemonCliBinDirectory } from "../src/daemon-host/runtime-spawn-context.ts";
import { launchNative, RuntimeProcessStartRejected } from "../src/daemon-host/runtime-spawn-process.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import { definition, initIngressRepo, installation, rpc, spawnCli } from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { revokeTestPolicyGroup, signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import {
  allowFixtureRuntimeInstances,
  openBootstrappedRepoCell as openRepoCellImported1,
  registerBootstrappedDaemonRepo,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";

// The real daemon, writer process, socket, CLI, and provider executable run in a dedicated user root.
// Keycloak wire behavior is a realm fixture; the fixed real-server mechanism is recorded in F-02C8A42D.
test("runtime CLI requires device login and bounded execution", { timeout: 120_000 }, async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-execution-logout-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "logout-repo",
    daemonId = "logout-test",
    githubCredentialRef = "credential:v1:logout-ci",
    githubToken = "logout-ci-fixture-token",
    realm = await serveKeycloak();
  const live = new Set<string>();
  let cleanupRuntimes = async () => {};
  let stop = async (): Promise<void> => {};
  t.after(async () => {
    writeFileSync(path.join(parent, "shutdown.all"), "shutdown");
    await cleanupRuntimes();
    await stop();
    await realm.close();
    removeTempRepository(parent);
  });
  initIngressRepo(root, process.getuid?.() ?? 0);
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
  writeFileSync(path.join(root, "delivery.ts"), "export const delivered = true;\n");
  execFileSync("git", ["add", "delivery.ts"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "test: delivery"], { cwd: root });
  const delivery = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  realm.bind(userRoot);
  realm.keycloak.account("owner");
  realm.keycloak.permit("owner", repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
  signInAt(userRoot, "owner");
  registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
  const executablePath = writeProviderExecutable(
    path.join(parent, "codex.mjs"),
    `
    import fs from "node:fs";
    import path from "node:path";
    if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);
    fs.readFileSync(0, "utf8");
    const id = process.env.HARNESS_ACTOR.split(":").at(-1), dir = ${JSON.stringify(parent)};
    console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
    const keys = ["HARNESS_EXECUTION_CREDENTIAL", "HARNESS_EXECUTION_EXPIRES_AT", "HARNESS_ACTOR", "HARNESS_DAEMON_USER_ROOT", "HARNESS_DAEMON_ID", "HARNESS_DAEMON_ENDPOINT", "HARNESS_DAEMON_REPO_ID", "HARNESS_CANONICAL_ROOT", "HARNESS_TASK_BOUND", "HARNESS_DAEMON_RELAY", "HARNESS_DAEMON_REMOTE_EDGE"];
    const envPath = path.join(dir, id + ".json");
    fs.writeFileSync(envPath + ".tmp", JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k]]))), { mode: 0o600 });
    fs.renameSync(envPath + ".tmp", envPath);
    const finish = () => {
      if (!fs.existsSync(path.join(dir, id + ".finish")) && !fs.existsSync(path.join(dir, "shutdown.all"))) return;
      watcher.close();
      console.log(JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Completed permitted task actions." } }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
    };
    const watcher = fs.watch(dir, finish);
    finish();
  `,
  );
  const opened = Promise.withResolvers<Awaited<ReturnType<typeof openRepoCell>>>();
  const daemon = await startDaemon({
    daemonId,
    userRoot,
    runtimeCredentialPort: {
      issue: () => githubCredentialRef,
      store: async () => {},
      resolve: async (reference) => {
        assert.equal(reference, githubCredentialRef);
        return githubToken;
      },
      remove: async () => {},
    } satisfies CredentialPort,
    buildSupersessionEnabled: false,
    openCell: (input) => {
      const opening = openRepoCell(input);
      opened.resolve(opening);
      return opening;
    },
    runtimeDiscover: () => [
      {
        installationId: "codex-fixture",
        kindId: "codex",
        executablePath,
        version: "1.0",
        observedAt: new Date().toISOString(),
      },
    ],
  });
  assert.ok("stop" in daemon);
  stop = daemon.stop;
  const rpc = (method: string, params: JsonObject) =>
      requestDaemonJsonRpcAt(daemon.endpoint, method, params, 1000, 30_000),
    run = (action: JsonObject) => {
      const method = commandDescriptorForAction(String(action.kind)).method;
      const { kind: _kind, ...payload } = action;
      return rpc(method, {
        repo: { repoId },
        payload: ["repo.task.run", "repo.task.read", "repo.trace.read"].includes(method) ? { action } : payload,
      });
    };
  cleanupRuntimes = async () => {
    if (live.size === 0) return;
    signInAt(userRoot, "owner");
    for (const runtimeSessionId of live) {
      await rpc("repo.agentRuntime.cancel", { repo: { repoId }, payload: { runtimeSessionId } });
    }
  };
  // Observe the actual writer open; cold startup is not a provider-event polling budget.
  await opened.promise;
  const status = await rpc("daemon.status", {});
  assert.ok((status.repos as JsonObject[]).some((repo) => repo.repoId === repoId && repo.state === "attached"));
  const instance = await rpc("daemon.runtimeInstance.create", {
    payload: {
      instanceId: "codex-worker",
      name: "Logout worker",
      kindId: "codex",
      installationId: "codex-fixture",
      providerId: "openai",
      models: ["fixture"],
      permissionMode: "workspace-write",
      authMode: "subscription",
      hostingCredentialRefsByRepo: { [repoId]: { github: githubCredentialRef } },
    },
  });
  assert.equal(instance.ok, true, JSON.stringify(instance));
  assert.equal((await run({ kind: "settings-update", runtimeAllowedInstances: ["codex-worker"] })).outcome, "applied");
  const taskId = "task-logout",
    executionId = "execution-logout";
  await createRealizedTaskPlanFixture(
    root,
    async () => {
      const created = await run({ kind: "task-create", taskId, title: "Logout runtime", presetId: "docs-task" });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await run({
        kind: "receipt-show",
        opId: created.opId,
        waitFor: ["git_verified", "worktree_visible"],
        timeoutMs: 5000,
      });
      return created;
    },
    (planPath: string) => run({ kind: "doc-submit", paths: [planPath] }),
    "Logout runtime",
  );
  const started = await run({ kind: "task-start", taskId, executionId });
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  const proposedDecision = await run({
    kind: "decision-propose",
    body: realizedDecisionBody("Runtime reviewer decision read"),
    jsonInput: JSON.stringify({
      title: "Runtime reviewer decision read",
      question: "Can the dispatched reviewer read its bound decision?",
      riskTier: "high",
      urgency: "high",
      vertical: "software/coding",
      preset: "standard-task",
      decisionClass: "ordinary",
      appliesTo: { modules: ["daemon"], productLines: [] },
      chosen: [{ id: "CH1", text: "Bind the reviewer to this decision" }],
      rejected: [{ id: "RJ1", text: "Allow arbitrary decisions", whyNot: "The dispatch scope is bounded" }],
      claims: [{ id: "C1", text: "The reviewer can read the bound decision.", loadBearing: true }],
      fulfillments: [],
    }),
  });
  assert.equal(proposedDecision.outcome, "applied", JSON.stringify(proposedDecision));
  const decisionId = String((JSON.parse(String(proposedDecision.evidence)) as { decisionId: string }).decisionId);
  const shownDecision = await run({ kind: "decision-show", decisionId, includeBody: true });
  assert.equal(shownDecision.outcome, "applied", JSON.stringify(shownDecision));
  const projection = () =>
    makeTaskProjection({ rootDir: root, eventStore: makeTaskEventReader({ rootDir: root, repoId }) });
  const read = projection(),
    packagePath = read.read(taskId).packagePath!;
  read.close();
  const launch = async (role: "implementation" | "reviewer") => {
    const result = await rpc("repo.agentRuntime.spawn", {
      repo: { repoId },
      payload: {
        runtimeInstanceId: "codex-worker",
        cwd: { scope: "repo-root" },
        taskId,
        ...(role === "reviewer" ? { role } : {}),
        ...(role === "reviewer"
          ? { reviewTarget: { kind: "task", taskId, executionId, digest: reviewerSubmissionDigest } }
          : {}),
        prompt: "Exercise logout boundaries.",
        dispatchKey: `logout-${role}`,
      },
    });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    live.add(String(result.runtimeSessionId));
    const runtime = String(result.runtimeSessionId),
      env = await waitForArrival(
        async () =>
          existsSync(path.join(parent, `${runtime}.json`))
            ? (JSON.parse(readFileSync(path.join(parent, `${runtime}.json`), "utf8")) as NodeJS.ProcessEnv)
            : null,
        watchFileArrival(path.join(parent, `${runtime}.json`)),
      );
    assert.equal(env.HARNESS_DAEMON_USER_ROOT, userRoot);
    assert.equal(env.HARNESS_DAEMON_ID, daemonId);
    assert.ok(env.HARNESS_EXECUTION_CREDENTIAL);
    assert.ok(Date.parse(env.HARNESS_EXECUTION_EXPIRES_AT!) > Date.now());
    const cli = async (args: string[], overrides: NodeJS.ProcessEnv = {}) => {
      const response = await spawnCli(["--root", root, "--json", ...args], { ...process.env, ...env, ...overrides });
      assert.ok(response.stdout.trim(), response.stderr);
      return JSON.parse(response.stdout) as JsonObject;
    };
    return { result, runtime, env, cli };
  };
  const implementation = await launch("implementation");
  const signedInRead = await implementation.cli(["task", "show", taskId]);
  assert.equal(signedInRead.outcome, "applied", JSON.stringify(signedInRead));
  const readSet = await implementation.cli(["task", "read-set", taskId]);
  assert.equal(readSet.outcome, "applied", JSON.stringify(readSet));
  const settings = await implementation.cli(["settings", "read"]);
  assert.equal(settings.outcome, "applied", JSON.stringify(settings));
  const decisionRead = await implementation.cli(["decision", "show", decisionId]);
  assert.equal(decisionRead.outcome, "applied", JSON.stringify(decisionRead));
  const ci = await implementation.cli(["task", "ci", taskId]);
  assert.equal(ci.code, "unsupported_command", JSON.stringify(ci));
  assert.match(String((ci.diagnostic as JsonObject | undefined)?.expectation), /task has no ci task-logout command/u);
  const events = await implementation.cli(["event", "list", "--type", "runtime_session_started", "--limit", "100"]);
  assert.equal(events.outcome, "applied", JSON.stringify(events));
  const eventRows = (JSON.parse(String(events.evidence)) as { rows: { type: string }[] }).rows;
  assert.ok(eventRows.length > 0, JSON.stringify(events));
  assert.ok(eventRows.every((row) => row.type === "runtime_session_started"));
  const logout = await rpc("daemon.rbac.manage", { operation: "logout", rootDir: root });
  assert.equal(logout.ok, true, JSON.stringify(logout));
  // dec_F01770FD0DCF72683B7C4C7A47/CH5: local execution needs the same current user session as Fleet.
  assert.equal((await implementation.cli(["task", "show", taskId])).code, "authentication_required");
  assert.equal(
    (await implementation.cli(["task", "progress", "append", taskId, "--text", "No session"])).code,
    "authentication_required",
  );
  signInAt(userRoot, "owner");
  for (const args of [
    ["event", "list", "--limit", "1"],
    ["task", "show", taskId],
    ["task", "read-set", taskId],
    ["doc", "status", "--task", taskId],
  ]) {
    const result = await implementation.cli(args);
    assert.equal(result.outcome, "applied", JSON.stringify(result));
  }
  const progress = await implementation.cli([
    "task",
    "progress",
    "append",
    taskId,
    "--text",
    "Worker continued after the device owner signed in again.",
  ]);
  assert.equal(progress.outcome, "applied", JSON.stringify(progress));
  for (const args of [["daemon", "stop"]]) {
    const denied = await implementation.cli(args);
    assert.equal(denied.code, "execution_credential_rejected", JSON.stringify(denied));
  }
  assert.notEqual((await implementation.cli(["task", "show", "task-other"])).code, "execution_credential_rejected");
  assert.equal((await implementation.cli(["task", "list"])).outcome, "applied");
  assert.equal(
    (await implementation.cli(["task", "progress", "append", "task-other", "--text", "wrong task"])).code,
    "execution_credential_rejected",
  );
  realm.keycloak.revoke("owner", repoId, ["repository-read"]);
  assert.equal((await implementation.cli(["event", "list"])).code, "authorization_denied");
  assert.equal((await implementation.cli(["task", "read-set", taskId])).code, "authorization_denied");
  realm.keycloak.permit("owner", repoId, ["repository-read"]);
  writeFileSync(path.join(root, "incoming.md"), "Logout execution evidence.\n");
  const artifact = await implementation.cli([
    "task",
    "artifact",
    "add",
    taskId,
    "--source",
    "incoming.md",
    "--destination",
    "artifacts/report.md",
  ]);
  assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
  writeFileSync(
    path.join(root, "harness", packagePath, "closeout.md"),
    `## Summary\nDelivered ${delivery}.\n## Verification\nReal daemon CLI logout refusal and reauthenticated progress passed.\n## Residual Risk\nIsolated fixture only.\n## Same Mechanism Elsewhere\nReviewer ingress uses the same independent credential.\n`,
  );
  const doc = await implementation.cli(["doc", "sync", "--submit", "--task", taskId]);
  assert.equal(doc.outcome, "applied", JSON.stringify(doc));
  const submitted = await implementation.cli(["task", "submit", taskId]);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const submittedProjection = projection();
  const reviewerSubmissionDigest = submissionDigest(
    submittedProjection.read(taskId).snapshot.executions.find((item) => item.executionId === executionId)!.submission!,
  );
  submittedProjection.close();
  // Owner forwards the frozen cut; the worker credential cannot perform this action.
  signInAt(userRoot, "owner");

  const reviewer = await launch("reviewer");
  assert.equal((await rpc("daemon.rbac.manage", { operation: "logout", rootDir: root })).ok, true);
  assert.equal((await reviewer.cli(["task", "show", taskId])).code, "authentication_required");
  signInAt(userRoot, "owner");
  const reviewerTaskShow = await reviewer.cli(["task", "show", taskId]);
  assert.equal(reviewerTaskShow.outcome, "applied", JSON.stringify(reviewerTaskShow));
  assert.equal((await reviewer.cli(["task", "read-set", taskId])).outcome, "applied");
  const reviewerDecisionRead = await reviewer.cli(["decision", "show", decisionId]);
  assert.equal(reviewerDecisionRead.outcome, "applied", JSON.stringify(reviewerDecisionRead));
  const dispatchId = String(reviewer.result.dispatchId),
    reportDir = path.join(root, "harness", packagePath, "artifacts/reports");
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(
    path.join(reportDir, `${dispatchId}.json`),
    JSON.stringify({
      verdict: "approved",
      reason: "The bounded runtime completed after device reauthentication.",
      evidenceChecked: ["isolated CLI receipts"],
      findings: [],
      resolutions: [],
    }),
  );
  writeFileSync(
    path.join(reportDir, `${dispatchId}.md`),
    "# Review\n\nVerified device session requirement and current permission refusal.\n",
  );
  const wrongReport = await reviewer.cli([
    "task",
    "review-execution",
    taskId,
    "--execution-id",
    executionId,
    "--review-id",
    "review-other",
    "--from-file",
    `harness/${packagePath}/artifacts/reports/${dispatchId}.json`,
  ]);
  assert.equal(wrongReport.code, "execution_credential_rejected", JSON.stringify(wrongReport));
  const review = await reviewer.cli([
    "task",
    "review-execution",
    taskId,
    "--execution-id",
    executionId,
    "--review-id",
    `review-${dispatchId}`,
    "--from-file",
    `harness/${packagePath}/artifacts/reports/${dispatchId}.json`,
  ]);
  assert.equal(review.outcome, "applied", JSON.stringify(review));
  const consent = await reviewer.cli(["task", "complete", taskId, "--consent"]);
  assert.equal(consent.code, "execution_credential_rejected", JSON.stringify(consent));
  // Verify local Ed25519 capability token: no Keycloak OAuth2 client was created for this dispatch,
  // tampering with the token fails closed across CLI reconnects, and the unmodified token stays valid.
  const clients = (await (
    await fetch(`${realm.url}/admin/realms/harness/clients?clientId=harness-execution-${dispatchId}`)
  ).json()) as { id: string }[];
  assert.equal(clients.length, 0, "local capability token dispatch must not create a Keycloak OAuth2 client");
  const originalCredential = String(reviewer.env.HARNESS_EXECUTION_CREDENTIAL ?? "");
  assert.match(originalCredential, /^harness-execution-/u);
  const tamperedCredential = originalCredential.slice(0, -1) + (originalCredential.endsWith("A") ? "B" : "A");
  assert.equal(
    (await reviewer.cli(["task", "show", taskId], { HARNESS_EXECUTION_CREDENTIAL: tamperedCredential })).code,
    "execution_credential_rejected",
  );
  assert.equal((await reviewer.cli(["task", "show", taskId])).outcome, "applied");
  signInAt(userRoot, "owner");
  const direct = { HARNESS_DAEMON_ENDPOINT: daemon.endpoint, HARNESS_DAEMON_RELAY: "" };
  for (const runtime of [implementation, reviewer]) {
    if (runtime === implementation) {
      const cancelled = await rpc("repo.agentRuntime.cancel", {
        repo: { repoId },
        payload: { runtimeSessionId: runtime.runtime },
      });
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    } else {
      assert.equal((await rpc("daemon.rbac.manage", { operation: "logout", rootDir: root })).ok, true);
      assert.equal((await reviewer.cli(["task", "show", taskId])).code, "authentication_required");
      signInAt(userRoot, "owner");
      writeFileSync(path.join(parent, `${runtime.runtime}.finish`), "finish");
    }
    // The stream records the outcome before the ledger does; settlement archives the stream only
    // after both terminal ledger events land, and only then is the credential's session settled.
    const dispatchId = String(runtime.result.dispatchId);
    const terminal = await waitForArrival(
      async () =>
        dispatchStreamPath(root, dispatchId).endsWith(path.join("archive", `${dispatchId}.jsonl`))
          ? (readDispatchStreamSummary(root, dispatchId)?.terminalOutcome ?? null)
          : null,
      watchFileArrival(dispatchStreamPath(root, dispatchId)),
    );
    assert.equal(
      terminal.payload.outcome,
      runtime === implementation ? "cancelled" : "succeeded",
      JSON.stringify(terminal),
    );
    live.delete(runtime.runtime);
    const refused = await runtime.cli(["task", "show", taskId], direct);
    assert.equal(refused.code, "execution_credential_rejected", JSON.stringify(refused));
  }
  await realm.close();
  const offline = await implementation.cli(["task", "show", taskId], direct);
  assert.notEqual(offline.outcome, "applied");
});

// Consolidated verbatim from packages/daemon/test/runtime-exit-proxy.integration.test.ts
describe("runtime-exit-proxy", () => {
  const openRepoCell = openRepoCellImported1;
  test(
    "default host proxy ends an already parked wait and refuses attach after archive authorization is revoked",
    { timeout: 30000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-exit-")),
        release = path.join(root, "release"),
        ready = path.join(root, "ready"),
        executablePath = writeProviderExecutable(
          path.join(root, "provider.mjs"),
          `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "proxy-provider" }));
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
      }, 10);
    `,
        ),
        definition = {
          schema: "agent-definition-snapshot/v1" as const,
          configVersion: 1,
          instanceId: "codex-proxy",
          installationId: "installation-codex",
          kindId: "codex" as const,
          providerId: "openai",
          model: "codex-model",
          reasoningEffort: null,
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription" as const,
        },
        installation = {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath,
          version: "1.0.0",
          observedAt: new Date().toISOString(),
        };
      const until = (check: () => boolean): Promise<void> =>
        waitForArrival(() => (check() ? true : null), watchDirectoryArrival(root));
      cloneGoldenGitRepo(root, { variant: "store" });
      const cell = await openRepoCell({
        repoId: workspaceId("proxy-exit"),
        rootDir: canonicalRoot(root),
        ownerId: "proxy-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, "user"),
          daemonId: "proxy-test",
          endpoint: path.join(root, "test.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Attached Tail",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => {
          return {
            definition,
            installation,
            executablePath: installation.executablePath,
            args: ["exec", "--json", "-"],
            env: process.env,
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
      });
      try {
        const binding = withPolicyGroup(
            { actor: { principal: { personId: "proxy-owner" }, executor: null }, source: "local" as const },
            "admin",
          ),
          taskId = "task-proxy-exit",
          created = await cell.run(
            { kind: "task-create", taskId, title: "Proxy archive", presetId: "docs-task" },
            binding,
          );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String(created.packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Proxy archive",
        );
        assert.equal((await cell.run({ kind: "task-start", taskId }, binding)).outcome, "applied");
        const receipt = await cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Wait for release",
              taskId,
              dispatchKey: "proxy-exit",
            },
            binding,
          ),
          runtimeSessionId = String(receipt.runtimeSessionId),
          dispatchId = String(receipt.dispatchId);
        await until(() => existsSync(ready));
        const live = await cell.attach(runtimeSessionId);
        assert.equal(live.initial.ok, true);
        let returned = false;
        const wait = cell.awaitRuntimeOutcome(runtimeSessionId).then(() => {
          returned = true;
        });
        // The original promise is still awaited below; observe cleanup rejection so a
        // primary assertion cannot be replaced by an unhandled waiter after cell.close().
        void wait.catch(() => undefined);
        assert.equal(returned, false);
        revokeTestPolicyGroup("proxy-owner", "admin");
        writeFileSync(release, "exit");
        await until(() => Boolean(readDispatchStreamSummary(root, dispatchId)?.terminalOutcome));
        const stream = readDispatchStreamSummary(root, dispatchId)!;
        assert.equal(stream.process?.exited, true);
        assert.equal(stream.process?.exitCode, 0);
        assert.equal(stream.terminalOutcome?.payload.outcome, "failed");
        assert.match(stream.terminalOutcome!.body, /Runtime archive publication failed:/);
        // The process stream crosses IPC independently of the local archive file. Observe
        // its public EOF, rather than treating a filesystem marker as the host stream cut.
        let frame = await live.next();
        while (frame !== null && frame.type !== "exit") frame = await live.next();
        assert.equal(frame?.type, "exit", "a denied publication must still end the physical stream");
        live.detach();
        const stopped = await cell.attach(runtimeSessionId);
        stopped.detach();
        assert.equal(stopped.initial.ok, false);
        assert.equal(returned, false, "a denied local terminal stream must not settle the lifecycle waiter");
        const proxyEventReader = makeTaskEventReader({ repoId: "proxy-exit", rootDir: root }),
          proxyHeadRevision = proxyEventReader.read().revision,
          projection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(root, ".harness/cache/proxy-exit-observer.sqlite"),
            eventStore: proxyEventReader,
          });
        try {
          projection.catchUp();
          assert.ok(projection.readCut().watermark >= proxyHeadRevision);
          assert.equal(
            projection.readRuntimeSession(runtimeSessionId)?.outcome,
            null,
            "denied publication must not become canonical success",
          );
        } finally {
          projection.close();
        }
        const observed = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
        assert.equal(observed.session.liveness, "live", "public query retains the last center-accepted observation");
        assert.equal(observed.settlement, null, "denied publication cannot become a canonical settlement");
        assert.equal(observed.result, null);
        assert.equal(stream.terminalOutcome?.payload.outcome, "failed");
        assert.equal(stream.terminalOutcome?.payload.reasonCode, "runtime_archive_failed");
        const terminal = stream.terminalOutcome!,
          canonicalAction = {
            kind: "event" as const,
            type: "runtime_session_outcome_observed" as const,
            opId: "proxy-canonical-outcome",
            payload: { ...terminal.payload, outcome: "cancelled" as const },
            resultBody: terminal.body,
          };
        await assert.rejects(cell.runtimeIngress(canonicalAction, binding), { code: "authorization_denied" });
        const restored = withPolicyGroup(binding, "admin");
        const exited = await cell.runtimeIngress(
          {
            kind: "event" as const,
            type: "runtime_session_exited" as const,
            opId: "proxy-canonical-exited",
            payload: { runtimeSessionId },
          },
          restored,
        );
        assert.equal(exited.outcome, "applied", JSON.stringify(exited));
        const published = await cell.runtimeIngress(canonicalAction, restored);
        assert.equal(published.outcome, "applied", JSON.stringify(published));
        await wait;
        assert.equal(returned, true, "the parked runtime wait settles after the center accepts the outcome");
        const canonical = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
        assert.equal(
          canonical.session.activity.outcome,
          "cancelled",
          "canonical outcome must beat the local failed stream",
        );
        assert.equal(readDispatchStreamSummary(root, dispatchId)?.terminalOutcome?.payload.outcome, "failed");
      } finally {
        writeFileSync(release, "exit");
        await cell.close();
        removeTempRepository(root);
      }
    },
  );

  test(
    "writer bridge reclaims a terminal run while a parallel run stays live and reclaims failed launches",
    { timeout: process.platform === "win32" ? 180_000 : 30000 },
    async () => {
      const sweeps: (readonly string[])[] = [],
        reclaimed: string[] = [],
        sweepWaiters = new Set<() => void>();
      const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-exit-")),
        executablePath = writeProviderExecutable(
          path.join(root, "provider.mjs"),
          `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "proxy-provider" }));
      fs.writeFileSync(process.env.TMPDIR + "/ready", "ready");
      const timer = setInterval(() => {
        if (!fs.existsSync(process.env.TMPDIR + "/release")) return;
        clearInterval(timer);
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
      }, 10);
    `,
        ),
        definition = {
          schema: "agent-definition-snapshot/v1" as const,
          configVersion: 1,
          instanceId: "codex-proxy",
          installationId: "installation-codex",
          kindId: "codex" as const,
          providerId: "openai",
          model: "codex-model",
          reasoningEffort: null,
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription" as const,
        },
        installation = {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath,
          version: "1.0.0",
          observedAt: new Date().toISOString(),
        };
      const until = (check: () => boolean): Promise<void> =>
        waitForArrival(
          () => (check() ? true : null),
          (arrive) => {
            sweepWaiters.add(arrive);
            const stopDirectory = watchDirectoryArrival(root)(arrive);
            return () => {
              sweepWaiters.delete(arrive);
              stopDirectory();
            };
          },
        );
      cloneGoldenGitRepo(root, { variant: "store" });
      const cellInput: Parameters<typeof openRepoCell>[0] = {
        repoId: workspaceId("proxy-exit"),
        rootDir: canonicalRoot(root),
        ownerId: "proxy-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, "user"),
          daemonId: "proxy-test",
          endpoint: path.join(root, "test.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Attached Tail",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        reclaimSettledRuntimeTempDirectories: (ids) => {
          sweeps.push(ids);
          for (const wake of sweepWaiters) wake();
          return [];
        },
        listRuntimeTempSessionIds: () =>
          existsSync(path.join(root, "temp"))
            ? readdirSync(path.join(root, "temp"), { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && entry.name.startsWith("runtime_"))
                .map((entry) => entry.name)
            : [],
        reclaimRuntimeTempDirectory: (_instanceId, id) => {
          reclaimed.push(id);
          removeTempRepository(path.join(root, "temp", id));
          return reclaimed.length === 2
            ? Object.assign(new Error("EBUSY: bridge reclaim refusal"), { code: "EBUSY" })
            : null;
        },
        runtimeLaunch: (input, persistence) => {
          if (input.env.FAIL_LAUNCH)
            throw new RuntimeProcessStartRejected(
              Object.assign(new Error("fixture launch refused"), { code: "fixture_refused" }),
            );
          return launchNative(input, persistence);
        },
        prepareRuntimeLaunch: async (_instanceId, request) => {
          const temp = path.join(root, "temp", request.runtimeSessionId!);
          mkdirSync(temp, { recursive: true });
          return {
            definition,
            installation,
            executablePath: installation.executablePath,
            args: ["exec", "--json", "-"],
            env: {
              ...process.env,
              TMPDIR: path.join(root, "temp", request.runtimeSessionId!),
              ...(request.prompt.includes("fail launch") ? { FAIL_LAUNCH: "1" } : {}),
            },
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
      };
      let cell = await openRepoCell(cellInput);
      try {
        const binding = withPolicyGroup(
            { actor: { principal: { personId: "proxy-owner" }, executor: null }, source: "local" as const },
            "admin",
          ),
          taskId = "task-proxy-exit";
        for (const id of [taskId, "task-parallel-temp", "task-failed-temp"]) {
          const created = await cell.run(
            { kind: "task-create", taskId: id, title: id, presetId: "docs-task" },
            binding,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          await waitForFixturePublication(cell, created.opId, binding);
          await realizeTaskPlanFixture(
            root,
            String(created.packagePath),
            (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
            id,
          );
          assert.equal((await cell.run({ kind: "task-start", taskId: id }, binding)).outcome, "applied");
        }
        const receipt = await cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Wait for release",
              taskId,
              dispatchKey: "proxy-exit",
            },
            binding,
          ),
          runtimeSessionId = String(receipt.runtimeSessionId);
        const temp = path.join(root, "temp", runtimeSessionId);
        await until(() => existsSync(path.join(temp, "ready")));
        assert.equal(sweeps.length, 1, "open-time sweep crosses the actual writer bridge");
        assert.deepEqual(sweeps[0], [], "an empty repo authorizes no global directories");
        const second = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Keep running",
            taskId: "task-parallel-temp",
            dispatchKey: "parallel-temp",
            permissionMode: "read-only",
          },
          binding,
        );
        const secondId = String(second.runtimeSessionId),
          secondTemp = path.join(root, "temp", secondId);
        await until(() => existsSync(path.join(secondTemp, "ready")));
        writeFileSync(path.join(temp, "release"), "exit");
        await cell.awaitRuntimeOutcome(runtimeSessionId);
        assert.equal(existsSync(temp), false, "terminated run's temporary contents disappear");
        assert.equal(existsSync(secondTemp), true, "parallel live run retains its TMPDIR");
        assert.ok(reclaimed.includes(runtimeSessionId));
        assert.equal(reclaimed.includes(secondId), false);
        await cell.cancelRuntime({ runtimeSessionId: secondId }, binding);
        await cell.awaitRuntimeOutcome(secondId);
        assert.equal(existsSync(secondTemp), false);
        const terminal = readDispatchStreamSummary(root, String(second.dispatchId))!.terminalOutcome!;
        assert.equal(terminal.payload.outcome, "cancelled");
        assert.match(terminal.body, /EBUSY: bridge reclaim refusal/);
        await assert.rejects(
          cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "fail launch",
              taskId: "task-failed-temp",
              dispatchKey: "failed-temp",
              permissionMode: "read-only",
            },
            binding,
          ),
          { code: "fixture_refused", message: "fixture launch refused" },
        );
        assert.equal(reclaimed.length, 3, "failed provider launch also crosses the reclaim bridge");
        assert.equal(existsSync(path.join(root, "temp", reclaimed[2]!)), false);
        // Model the settlement reclaim failure this startup sweep exists to retry: the terminal
        // runs' local directories survived their streams being archived.
        for (const id of [runtimeSessionId, secondId]) mkdirSync(path.join(root, "temp", id), { recursive: true });
        await cell.close();
        cell = await openRepoCell(cellInput);
        // Repository readiness no longer waits for node-local maintenance.
        await until(() => sweeps.length === 2);
        assert.equal(sweeps.length, 2);
        assert.deepEqual(
          [...sweeps[1]!].sort(),
          [runtimeSessionId, secondId].sort(),
          "startup bridge carries the repository's terminal IDs even after streams are archived",
        );
      } finally {
        await cell.close();
        removeTempRepository(root);
      }
    },
  );

  const exitReadDispatchId = "dispatch_000000000000000000000007";

  for (const role of ["implementation", "reviewer"] as const) {
    test(`${role}: local stream cannot turn a denied canonical settlement into a terminal read`, (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-exit-read-"));
      t.after(() => removeTempRepository(rootDir));
      let session: RuntimeSession = {
        runtimeSessionId: "runtime-exit-read",
        instanceId: "instance-test",
        installationId: "installation-test",
        kindId: "codex",
        definitionSnapshotRef: "artifact:runtime-definition/test",
        providerSessionId: null,
        transcriptRef: null,
        launchGeneration: 1,
        liveness: "live",
        attachable: true,
        taskBindings: [],
        outcome: null,
        exitCode: null,
        resultRef: null,
        lastObservedAt: "2026-10-03T11:00:00.000Z",
      };
      const dispatch = {
        payload: {
          dispatchId: exitReadDispatchId,
          runtimeSessionId: session.runtimeSessionId,
          definitionSnapshotRef: session.definitionSnapshotRef,
          role,
        },
      };
      const admitted = lifecycleEvent("R", session.runtimeSessionId, {
          instanceId: session.instanceId,
          source: "local",
          dispatchId: exitReadDispatchId,
        }),
        projection = {
          readDispatchLifecycle: dispatchLifecycleReadOf(() => [admitted]),
          readCut: () => ({ status: "ready", watermark: 3, sourceRevision: 3 }),
          readRuntimeSession: () => session,
          readRuntimeSessions: () => [session],
          readRuntimeSessionEvents: () => [],
          readRuntimeSessionEventsByType: () => [],
          readRuntimeInstallation: () => null,
          readRuntimeInstallations: () => [],
          readRuntimeDispatch: () => dispatch,
          readTaskRuntimeBatch: () => ({ rows: [] }),
          listEntities: () => [],
        } as unknown as TaskProjection;
      const reads = makeAgentRuntimeReadModel({
        projection,
        store: { readContentBlob: () => null } as never,
        now: () => "2099-01-01T00:00:00.000Z",
      });
      const writer = openDispatchStream(rootDir, {
        dispatchId: exitReadDispatchId,
        runtimeSessionId: session.runtimeSessionId,
        taskId: null,
        executionId: null,
        instanceId: session.instanceId,
        startedAt: session.lastObservedAt,
      });
      appendRuntimeWorkerRecord(rootDir, exitReadDispatchId, { kind: "process_started", pid: process.pid });
      assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).session.liveness, "live");
      appendRuntimeWorkerRecord(rootDir, exitReadDispatchId, { kind: "process_exit", exitCode: 0, signal: null });
      const exited = projection.readRuntimeSession(session.runtimeSessionId)!;
      assert.equal(exited.liveness, "live");
      assert.equal(
        reads.session({ runtimeSessionId: session.runtimeSessionId }).session.attachCapability,
        "unsupported",
      );
      assert.equal(exited.outcome, null);
      assert.equal(exited.exitCode, null);
      assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).settlement, null);
      assert.equal(
        reads.session({ runtimeSessionId: session.runtimeSessionId }).session.liveness,
        "live",
        "public queries retain the last accepted observation when settlement is denied",
      );
      const body = "Worker finished.\nRuntime archive publication failed: authentication_required",
        sha256 = createHash("sha256").update(body).digest("hex"),
        resultRef = `artifact:runtime-result/sha256/${sha256}`;
      writer.appendTerminalOutcome(
        {
          payload: {
            runtimeSessionId: session.runtimeSessionId,
            dispatchId: exitReadDispatchId,
            outcome: "failed",
            exitCode: 0,
            reasonCode: "runtime_archive_failed",
            resultRef,
            result: { sha256, size: Buffer.byteLength(body), mediaType: "text/plain" },
            endedAt: "2026-10-03T11:54:11.000Z",
          },
          body,
          reason: "Worker finished",
        },
        "2026-10-03T11:54:11.000Z",
      );
      const failed = projection.readRuntimeSession(session.runtimeSessionId)!;
      assert.equal(failed.liveness, "live");
      assert.equal(failed.outcome, null);
      assert.equal(failed.reasonCode, undefined);
      assert.equal(failed.exitCode, null);
      assert.equal(failed.resultRef, null);
      assert.equal(reads.overview({}).sessions[0]?.liveness, "live");
      assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).result, null);
      assert.equal(session.liveness, "live", "local evidence must not write the canonical projection");
      assert.equal(session.outcome, null);
      session = { ...session, liveness: "exited", attachable: false, outcome: "cancelled" };
      const canonical = projection.readRuntimeSession(session.runtimeSessionId)!;
      assert.equal(canonical.outcome, "cancelled");
      assert.equal(canonical.resultRef, null, "local terminal text must not replace a canonical outcome");
    });
  }

  test("local runtime claims do not establish a principal after interactive logout", async (t) => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-logout-")),
      realm = await serveKeycloak();
    t.after(async () => {
      await realm.close();
      removeTempRepository(userRoot);
    });
    realm.bind(userRoot);
    realm.keycloak.account("person-runtime-test");
    signInAt(userRoot, "person-runtime-test");
    const oidc = createIdentitySession(userRoot, {
        // The shared policy fixture implements grants; this test also exercises OIDC revocation.
        fetch: (input, init) =>
          String(input).endsWith("/protocol/openid-connect/revoke")
            ? Promise.resolve(new Response(null, { status: 204 }))
            : fetch(input, init),
      }),
      executor = { kind: "agent" as const, id: "runtime-session:runtime-test" },
      provenance = { ...auth, sessionEnvironment: { HARNESS_ACTOR: "agent:runtime-session:runtime-test" } };
    assert.equal(
      (await binding(userRoot, await oidc.bind(provenance), executor)).actor.principal.personId,
      "person-runtime-test",
    );
    await oidc.logout();
    await assert.rejects(
      binding(
        userRoot,
        {
          ...(await oidc.bind(provenance)),
          authorizationCenter: async () => {
            throw new Error("principal binding must precede online authorization");
          },
        },
        executor,
      ),
      { code: "authentication_required" },
    );
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-spawn-ingress-binding.integration.test.ts
test("daemon ingress preserves executor-scoped task-bound runtime spawn", { timeout: 300_000 }, async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-ingress-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    workerRoot = path.join(root, ".worktrees", "worker"),
    executablePath = writeProviderExecutable(path.join(parent, "codex-stub.mjs"), "process.exit(0);\n"),
    repoId = "runtime-spawn-ingress",
    uid = process.getuid?.() ?? 0;
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
  writeFileSync(path.join(root, "delivery.ts"), "export const delivered = true;\n");
  execFileSync("git", ["add", "delivery.ts"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "test: runtime delivery"], { cwd: root });
  const deliveryCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  execFileSync("git", ["worktree", "add", "--detach", workerRoot, deliveryCommit], { cwd: root });
  const originalPath = process.env.PATH;
  writeProviderExecutable(
    path.join(parent, "gh"),
    'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
  );
  process.env.PATH = `${parent}${path.delimiter}${originalPath ?? ""}`;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  registerDaemonRepo({
    canonicalRoot: root,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  });
  mkdirSync(path.join(workerRoot, "packages", "cli", "src"), {
    recursive: true,
  });
  writeFileSync(path.join(workerRoot, "packages", "cli", "src", "index.ts"), "export {};\n");
  const auth = {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: {
      ownerUid: uid,
      source: "unix-socket-filesystem-owner-boundary",
    },
  } as const;
  const ingressDefinition = {
      ...definition,
      authMode: "subscription" as const,
    },
    ingressInstallation = { ...installation, executablePath },
    claudeInstallation = {
      ...ingressInstallation,
      installationId: "installation-claude",
      kindId: "claude" as const,
      // The shared witness is Codex-shaped; Claude's launch contract declares its own floor.
      version: "2.1.305 (Claude Code)",
    },
    codexOperatorInstallation = { ...ingressInstallation, installationId: "installation-codex-operator-route" },
    codexReadOnlyInstallation = { ...ingressInstallation, installationId: "installation-codex-read-only-route" },
    codexBypassInstallation = { ...ingressInstallation, installationId: "installation-codex-bypass-route" };
  let launchedEnv: NodeJS.ProcessEnv | null = null,
    launchedPrompt = "",
    launchedPersistence: { readonly callbackRelay?: { readonly endpoint: string; readonly path: string } } | null =
      null,
    launchCount = 0;
  const host = await openDaemonHost({
    daemonId: "runtime-spawn-ingress",
    userRoot,
    runtimeDiscover: () => [
      ingressInstallation,
      claudeInstallation,
      codexOperatorInstallation,
      codexReadOnlyInstallation,
      codexBypassInstallation,
    ],
    runtimeLaunch: (prepared, persistence) => {
      launchedEnv = prepared.env;
      launchedPrompt = prepared.prompt;
      launchedPersistence = persistence;
      launchCount += 1;
      const pid = syntheticStoppedPid(launchCount);
      recordStoppedFixtureContainment(persistence, pid);
      return {
        pid,
        onOutput: (listener) => {
          queueMicrotask(() =>
            listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-task-session" })}\n`),
          );
        },
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      };
    },
  });
  await host.attachmentsSettled();
  const createReadyTask = async (taskId: string, title: string, appendix = ""): Promise<void> => {
    await createRealizedTaskPlanFixture(
      root,
      async () => {
        const created = await host.run(repoId, { kind: "task-create", taskId, title }, auth);
        const publication = await host.run(
          repoId,
          {
            kind: "receipt-show",
            opId: created.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 5000,
          },
          auth,
        );
        assert.equal(publication.wait?.state, "satisfied", JSON.stringify(publication));
        return created;
      },
      (planPath) => host.run(repoId, { kind: "doc-submit", paths: [planPath] }, auth),
      title,
      appendix,
    );
  };
  let transportConnections = 0;
  const endpoint = localUserDaemonEndpoint(userRoot, "runtime-spawn-ingress"),
    transport = createUnixSocketTransportServer({
      daemonId: "runtime-spawn-ingress",
      socketPath: endpoint,
      createProtocolServer: (authContext, emit) => {
        transportConnections += 1;
        return createJsonRpcProtocolServer({
          host,
          build: { commit: null },
          authContext,
          emit,
        });
      },
    });
  await transport.start();
  try {
    await t.test("doc status RPC reads use one projection session without nesting", async () => {
      const result = await rpc(host, auth, "repo.task.read", {
        repo: { repoId },
        payload: { action: { kind: "doc-status", paths: ["harness.yaml"] } },
      });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
      assert.match(String(result.evidence), /^doc-scan:/u);
    });
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: ingressDefinition.instanceId,
        name: "Codex Review",
        kindId: ingressDefinition.kindId,
        installationId: ingressDefinition.installationId,
        providerId: ingressDefinition.providerId,
        models: [ingressDefinition.model],
        permissionMode: "workspace-write",
        isolationState: "enforced",
        codex: { reasoningEffort: ingressDefinition.reasoningEffort, fast: ingressDefinition.fast },
        authMode: ingressDefinition.authMode,
      },
      auth,
    );
    await allowFixtureRuntimeInstances(host, repoId, auth, [ingressDefinition.instanceId]);
    const spawnRpc = (payload: Record<string, unknown>) =>
      rpc(host, auth, "repo.agentRuntime.spawn", { repo: { repoId }, payload });
    const readSyncedTaskSnapshot = (taskId: string, projectionName: string, minRevision: number) => {
      const projection = makeTaskProjection({
        rootDir: root,
        projectionPath: path.join(parent, projectionName),
        eventStore: makeTaskEventReader({ repoId, rootDir: root }),
      });
      try {
        projection.catchUp();
        const read = projection.read(taskId);
        assert.ok(read.watermark >= minRevision);
        return read.snapshot;
      } finally {
        projection.close();
      }
    };
    await t.test("server binds the dispatched RuntimeSession to the task execution", async () => {
      const taskId = "task-runtime-agent",
        executionId = "exec-runtime-agent";
      await createReadyTask(taskId, "Agent runtime");
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      const receipt = await spawnRpc({
        runtimeInstanceId: ingressDefinition.instanceId,
        cwd: { scope: "repo-relative", path: ".worktrees/worker" },
        prompt: "Inspect the task.\n\n```sh\nnode packages/cli/src/index.ts --version\n```",
        taskId,
        dispatchKey: "agent-task-bound",
      });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal((receipt.authorizationDecision as { policyRef?: string } | null)?.policyRef, "keycloak-policy@1");
      assert.equal((receipt.authorizationDecision as { outcome?: string } | null)?.outcome, "allowed");
      assert.equal(launchedEnv?.HARNESS_ACTOR, `agent:runtime-session:${receipt.runtimeSessionId}`);
      assert.equal(launchedEnv?.HARNESS_DAEMON_USER_ROOT, userRoot);
      assert.equal(launchedEnv?.HARNESS_DAEMON_ID, "runtime-spawn-ingress");
      assert.equal(launchedEnv?.HARNESS_DAEMON_REPO_ID, repoId);
      const cliBinDir = daemonCliBinDirectory();
      if (cliBinDir) assert.ok(String(launchedEnv?.PATH).split(path.delimiter).includes(cliBinDir));
      if (process.platform === "win32") {
        assert.equal(launchedEnv?.HARNESS_DAEMON_ENDPOINT, endpoint);
        assert.equal(launchedEnv?.HARNESS_DAEMON_RELAY, undefined);
        assert.equal(launchedPersistence?.callbackRelay, undefined);
      } else {
        assert.match(
          String(launchedEnv?.HARNESS_DAEMON_ENDPOINT),
          /\/tmp\/harness-anything-\d+\/r-[a-f0-9]{24}\.sock$/u,
        );
        assert.equal(launchedEnv?.HARNESS_DAEMON_RELAY, "1");
        assert.doesNotMatch(String(launchedEnv?.HARNESS_DAEMON_ENDPOINT), /daemon-[a-f0-9-]*\.sock$/u);
        assert.equal(launchedPersistence?.callbackRelay?.path, launchedEnv?.HARNESS_DAEMON_ENDPOINT);
        assert.equal(launchedPersistence?.callbackRelay?.endpoint, endpoint);
      }
      assert.match(launchedPrompt, new RegExp(`Repository id: ${repoId}`, "u"));
      assert.ok(launchedPrompt.includes("Repository registration: enabled"));
      assert.equal(launchedPrompt.includes("Canonical repository root"), false);
      assert.ok(launchedPrompt.includes(`Worker repository root: ${realpathSync.native(workerRoot)}`));
      assert.ok(
        launchedPrompt.includes(
          `Task package root: ${path.join(realpathSync.native(root), "harness", "tasks", "task-runtime-agent-agent-runtime")}`,
        ),
      );
      assert.ok(launchedPrompt.includes(`Canonical Task ID: ${taskId}`));
      assert.match(launchedPrompt, new RegExp(`Runtime actor: agent:runtime-session:${receipt.runtimeSessionId}`, "u"));
      if (process.platform === "win32") {
        assert.ok(launchedPrompt.includes(`Daemon user root: ${userRoot}`));
        assert.ok(launchedPrompt.includes("Daemon id: runtime-spawn-ingress"));
      } else {
        assert.equal(launchedPrompt.includes(userRoot), false);
        assert.equal(launchedPrompt.includes("Daemon id: runtime-spawn-ingress"), false);
      }
      assert.ok(launchedPrompt.includes(`Daemon endpoint: ${launchedEnv?.HARNESS_DAEMON_ENDPOINT}`));
      const started = makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.find(
          (event) =>
            event.type === "runtime_session_started" && event.payload.runtimeSessionId === receipt.runtimeSessionId,
        );
      assert.deepEqual(started?.type === "runtime_session_started" && started.payload.taskBinding, {
        taskId,
        executionId,
      });
      const bound = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === receipt.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(bound?.type, "runtime_session_task_bound");
      assert.deepEqual(bound?.actor.executor, {
        kind: "agent",
        id: `runtime-session:${receipt.runtimeSessionId}`,
      });
      assert.deepEqual(
        bound?.type === "runtime_session_task_bound" && {
          taskId: bound.payload.taskId,
          executionId: bound.payload.executionId,
        },
        { taskId, executionId },
      );
      const claimedSnapshot = readSyncedTaskSnapshot(
        taskId,
        "claimed-runtime-projection.sqlite",
        bound.workspaceRevision,
      );
      assert.deepEqual(claimedSnapshot.lease?.actor.executor, {
        kind: "agent",
        id: `runtime-session:${receipt.runtimeSessionId}`,
      });
      assert.deepEqual(claimedSnapshot.executions[0]?.actor.executor, {
        kind: "agent",
        id: `runtime-session:${receipt.runtimeSessionId}`,
      });
      const session = await waitForArrival(async () => {
        const overview = await host.read(repoId, "repo.agentRuntime.overview", {}, auth),
          projected = overview.sessions.find((candidate) => candidate.runtimeSessionId === receipt.runtimeSessionId);
        return projected?.associations.some(
          (association) => association.taskId === taskId && association.executionId === executionId,
        )
          ? projected
          : null;
      }, watchDirectoryArrival(parent));
      assert.equal(
        session?.associations.some(
          (association) => association.taskId === taskId && association.executionId === executionId,
        ),
        true,
      );
    });
    await t.test("the real CLI carries --agent identity through the daemon into the provider mission", async () => {
      const taskId = "task-runtime-cli-agent";
      await createReadyTask(taskId, "CLI agent runtime");
      const installed = await host.run(
        repoId,
        {
          kind: "agent-install",
          declaration: {
            schema: "agent-declaration/v1",
            id: "sol-reviewer",
            name: "Sol Reviewer",
            instructions: "Include AGENT_CLI_INGRESS_WITNESS in the review.",
            runtimes: [{ type: "codex" }],
            permissionMode: "read-only",
            role: "worker",
          },
        },
        auth,
      );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      const result = await spawnCli(
        [
          "--root",
          workerRoot,
          "--json",
          "agent",
          "run",
          "sol-reviewer",
          "--task",
          taskId,
          "--instance",
          ingressDefinition.instanceId,
          "--prompt",
          "Review through the declared identity.",
        ],
        {
          ...launchedEnv,
          HARNESS_ACTOR: undefined,
          HARNESS_EXECUTION_CREDENTIAL: undefined,
          HARNESS_EXECUTION_EXPIRES_AT: undefined,
          HARNESS_DAEMON_ENDPOINT: endpoint,
          HARNESS_DAEMON_RELAY: undefined,
        },
      );
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
      assert.equal(receipt.outcome, "running", JSON.stringify(receipt));
      assert.equal(receipt.code, undefined, JSON.stringify(receipt));
      assert.deepEqual(
        { ledgerAccess: receipt.ledgerAccess, reportDelivery: receipt.reportDelivery },
        { ledgerAccess: "unavailable", reportDelivery: "stdout" },
      );
      assert.match(
        launchedPrompt,
        /^# Agent Identity: Sol Reviewer \(sol-reviewer\)[\s\S]*AGENT_CLI_INGRESS_WITNESS[\s\S]*# Assigned Mission\n本任务的 task_plan\.md 全文如下（已内嵌，不必再读文件）：\n\n# CLI agent runtime\n\n## Brief[\s\S]*# 台账查询引导[\s\S]*\n\nReview through the declared identity\.[\s\S]*# Read-only Dispatch Contract[\s\S]*final stdout/u,
      );
    });
    await t.test("sealed runtimes receive a callback relay without opening operator routes", async () => {
      const directEndpoint = localUserDaemonEndpoint(userRoot, "runtime-spawn-ingress"),
        cases = [
          {
            id: "claude-direct-route",
            kindId: "claude" as const,
            installationId: claudeInstallation.installationId,
            permissionMode: "workspace-write" as const,
            isolationState: "enforced" as const,
            provider: "anthropic",
            extra: { claude: {} },
          },
          {
            id: "codex-operator-route",
            kindId: "codex" as const,
            installationId: codexOperatorInstallation.installationId,
            permissionMode: "workspace-write" as const,
            isolationState: "operator-environment" as const,
            provider: "openai",
            extra: { codex: {} },
          },
          {
            id: "codex-read-only-route",
            kindId: "codex" as const,
            installationId: codexReadOnlyInstallation.installationId,
            permissionMode: "read-only" as const,
            isolationState: "enforced" as const,
            provider: "openai",
            extra: { codex: {} },
          },
          {
            id: "codex-bypass-route",
            kindId: "codex" as const,
            installationId: codexBypassInstallation.installationId,
            permissionMode: "bypass" as const,
            isolationState: "enforced" as const,
            provider: "openai",
            extra: { codex: {} },
          },
        ];
      for (const [index, runtime] of cases.entries()) {
        await host.runtimeInstance(
          "daemon.runtimeInstance.create",
          {
            instanceId: runtime.id,
            name: runtime.id,
            kindId: runtime.kindId,
            installationId: runtime.installationId,
            providerId: runtime.provider,
            models: ["gpt-5.6-sol"],
            defaultModel: "gpt-5.6-sol",
            enabled: true,
            permissionMode: runtime.permissionMode,
            isolationState: runtime.isolationState,
            authMode: "subscription",
            ...runtime.extra,
          },
          auth,
        );
        const settings = (await host.read(repoId, "repo.settings.read", {}, auth)) as {
          settings: { runtime?: { allowedInstances?: readonly string[] } };
          entityRevision: number;
        };
        const allowed = await host.run(
          repoId,
          {
            kind: "settings-update",
            runtimeAllowedInstances: [...(settings.settings.runtime?.allowedInstances ?? []), runtime.id],
            expectedVersion: settings.entityRevision,
          },
          auth,
        );
        assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));
        const taskId = `task-runtime-direct-route-${String(index)}`;
        await createReadyTask(taskId, `Direct route ${runtime.id}`);
        assert.equal(
          (await host.run(repoId, { kind: "task-start", taskId, executionId: `exec-${taskId}` }, auth)).outcome,
          "applied",
        );
        const receipt = await spawnRpc({
          runtimeInstanceId: runtime.id,
          cwd: { scope: "repo-root" },
          prompt: `Direct route ${runtime.id}`,
          taskId,
          dispatchKey: runtime.id,
        });
        if (
          process.platform === "win32" &&
          runtime.kindId === "claude" &&
          runtime.permissionMode === "workspace-write"
        ) {
          assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
          assert.equal(receipt.code, "claude_workspace_sandbox_unavailable", JSON.stringify(receipt));
          continue;
        }
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        const receivesRelay =
          process.platform !== "win32" &&
          ((runtime.kindId === "codex" && runtime.isolationState === "enforced") ||
            (runtime.kindId === "claude" && runtime.permissionMode === "workspace-write"));
        if (receivesRelay) {
          assert.match(
            String(launchedEnv?.HARNESS_DAEMON_ENDPOINT),
            /\/tmp\/harness-anything-\d+\/r-[a-f0-9]{24}\.sock$/u,
          );
          assert.equal(launchedEnv?.HARNESS_DAEMON_RELAY, "1");
          assert.doesNotMatch(String(launchedEnv?.HARNESS_DAEMON_ENDPOINT), /daemon-[a-f0-9-]*\.sock$/u);
          assert.equal(launchedPersistence?.callbackRelay?.path, launchedEnv?.HARNESS_DAEMON_ENDPOINT);
          assert.equal(launchedPersistence?.callbackRelay?.endpoint, directEndpoint);
          assert.ok(launchedPrompt.includes(`Daemon endpoint: ${launchedEnv?.HARNESS_DAEMON_ENDPOINT}`));
        } else {
          assert.equal(launchedEnv?.HARNESS_DAEMON_ENDPOINT, directEndpoint);
          assert.equal(launchedEnv?.HARNESS_DAEMON_RELAY, undefined);
          assert.equal(launchedPersistence?.callbackRelay, undefined);
          assert.ok(launchedPrompt.includes(`Daemon endpoint: ${directEndpoint}`));
        }
      }
    });
    await t.test("the first dispatch holds the task lease and a concurrent second dispatch is rejected", async () => {
      const taskId = "task-runtime-dispatcher-handoff";
      await createReadyTask(taskId, "Dispatcher handoff");
      const receipt = await spawnRpc({
        runtimeInstanceId: ingressDefinition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Dispatcher hands off to the runtime session.",
        taskId,
        dispatchKey: "dispatcher-handoff",
      });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal((receipt.authorizationDecision as { policyRef?: string } | null)?.policyRef, "keycloak-policy@1");
      assert.equal((receipt.authorizationDecision as { outcome?: string } | null)?.outcome, "allowed");
      const bound = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === receipt.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(bound?.type, "runtime_session_task_bound");
      assert.deepEqual(bound?.actor.executor, {
        kind: "agent",
        id: `runtime-session:${receipt.runtimeSessionId}`,
      });
      assert.equal(
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_dispatch_requested" &&
              event.payload.runtimeSessionId === receipt.runtimeSessionId &&
              event.payload.dispatchId === receipt.dispatchId,
          ),
        true,
        "the first dispatch must be durably recorded before the redispatch attempt",
      );
      const launchesAfterFirst = launchCount,
        [concurrent, unrelated] = await Promise.all([
          rpc(host, auth, "repo.agentRuntime.spawn", {
            repo: { repoId },
            payload: {
              runtimeInstanceId: ingressDefinition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "A second dispatcher must not share the execution lease.",
              taskId,
              dispatchKey: "dispatcher-handoff-concurrent",
            },
          }),
          // The unrelated write is an event of the task API; the test timeout is the hang guard.
          createReadyTask("task-runtime-dispatcher-unrelated", "Dispatcher unrelated write"),
        ]);
      assert.equal(concurrent.outcome, "op_rejected", JSON.stringify(concurrent));
      assert.equal(concurrent.code, "runtime_task_writer_conflict", JSON.stringify(concurrent));
      assert.match(String(concurrent.rejectionExplanation), new RegExp(String(receipt.runtimeSessionId), "u"));
      assert.equal(launchCount, launchesAfterFirst, "the rejected dispatch must not launch a provider");
      assert.equal(unrelated, undefined);
      const snapshot = readSyncedTaskSnapshot(taskId, "dispatcher-handoff-projection.sqlite", bound.workspaceRevision);
      assert.equal(
        snapshot.decisionRelations.some(
          (relation) =>
            relation.sourceRef === `runtime-session/${receipt.runtimeSessionId}` &&
            relation.targetRef === `task/${taskId}` &&
            relation.relationType === "executes" &&
            relation.state === "active",
        ),
        true,
      );
    });
    await t.test("a lagging task identity projection rejects without scanning canonical batches", () => {
      let existsReads = 0;
      const cell = {
        projection: {
          readCut: () => ({ watermark: 2, sourceRevision: 3 }),
          readTaskExists: () => {
            existsReads += 1;
            return true;
          },
        },
        cellCodedError,
      };
      assert.throws(
        () => projectedTaskExists(cell, "task-projected"),
        (error: Error & { readonly code?: string }) =>
          error.code === "content_not_ready" && /watermark 2, source revision 3/u.test(error.message),
      );
      assert.equal(existsReads, 0);
    });
    await t.test("a worker cannot replace its relay with the private daemon endpoint", async () => {
      const scratchUserRoot = path.join(parent, "isolated-user");
      registerDaemonRepo({
        canonicalRoot: root,
        repoId,
        userRoot: scratchUserRoot,
        createConvenienceLinks: false,
      });
      const before = transportConnections;
      const result = await spawnCli(["--root", workerRoot, "--json", "task", "list"], {
        ...launchedEnv,
        HARNESS_DAEMON_USER_ROOT: scratchUserRoot,
        HARNESS_DAEMON_ID: "isolated",
        HARNESS_DAEMON_ENDPOINT: endpoint,
      });
      assert.equal(result.status, 1, `${result.stderr}\n${result.stdout}`);
      const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
      assert.equal(receipt.code, "daemon_target_conflict", JSON.stringify(receipt));
      assert.equal(
        transportConnections,
        before,
        "a conflicting target must be rejected before opening the parent daemon socket",
      );
    });
    await t.test("task mission leaves an unmatched shell glob to the provider", async () => {
      const taskId = "task-runtime-invalid-glob",
        executionId = "exec-runtime-invalid-glob";
      await createReadyTask(
        taskId,
        "Invalid glob",
        "```sh\nprintf 'inspect manifest' && rg runtime tools/test-tier-manifest.*.mjs\n```",
      );
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      const before = launchCount,
        receipt = await spawnRpc({
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-relative", path: ".worktrees/worker" },
          taskId,
          dispatchKey: "invalid-glob",
        });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal(launchCount, before + 1);
    });
    await t.test("task mission leaves a missing Node entry to the provider", async () => {
      const taskId = "task-runtime-missing-entry",
        executionId = "exec-runtime-missing-entry";
      await createReadyTask(taskId, "Missing entry", "```bash\nnode tools/missing-entry.mjs\n```");
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      const before = launchCount,
        receipt = await spawnRpc({
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-relative", path: ".worktrees/worker" },
          taskId,
          dispatchKey: "missing-entry",
        });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal(launchCount, before + 1);
    });
    await t.test("payload-reported executor remains rejected", async () => {
      const taskId = "task-runtime-mismatch",
        executionId = "exec-runtime-mismatch",
        caller = { kind: "agent", id: "codex-other" } as const;
      await createReadyTask(taskId, "Mismatched runtime");
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      const receipt = await spawnRpc({
        runtimeInstanceId: ingressDefinition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Wrong executor",
        taskId,
        dispatchKey: "agent-task-mismatch",
        executor: caller,
      });
      assert.equal(receipt.outcome, "op_rejected");
      assert.equal(receipt.code, "executor_binding_invalid");
    });
    await t.test("task-bound runtime without a lease starts and dispatches in one command", async () => {
      const taskId = "task-runtime-no-lease";
      await createReadyTask(taskId, "Runtime no lease");
      const receipt = await spawnRpc({
        runtimeInstanceId: ingressDefinition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Acquire the lease and dispatch",
        taskId,
        dispatchKey: "runtime-no-lease",
      });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
        started = events.findIndex((event) => event.type === "execution_started" && event.taskId === taskId),
        dispatched = events.findIndex(
          (event) =>
            event.type === "runtime_dispatch_requested" && event.payload.runtimeSessionId === receipt.runtimeSessionId,
        );
      assert.ok(started >= 0 && started < dispatched, events.map((event) => event.type).join(" -> "));
      const start = events[started];
      assert.equal(start?.type, "execution_started");
      if (start?.type === "execution_started")
        assert.deepEqual(start.payload.lease.actor.executor, {
          kind: "agent",
          id: `runtime-session:${receipt.runtimeSessionId}`,
        });
    });
    await t.test("a bare-person lease becomes the dispatched runtime's lease", async () => {
      const taskId = "task-runtime-human",
        executionId = "exec-runtime-human";
      await createReadyTask(taskId, "Human runtime");
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      const receipt = await spawnRpc({
        runtimeInstanceId: ingressDefinition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Inspect the human task",
        taskId,
        dispatchKey: "human-task-bound",
      });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal(launchedEnv?.HARNESS_ACTOR, `agent:runtime-session:${receipt.runtimeSessionId}`);
      const bound = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === receipt.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(bound?.type, "runtime_session_task_bound");
      assert.deepEqual(bound?.actor.executor, {
        kind: "agent",
        id: `runtime-session:${receipt.runtimeSessionId}`,
      });
      assert.deepEqual(
        bound?.type === "runtime_session_task_bound" && {
          taskId: bound.payload.taskId,
          executionId: bound.payload.executionId,
        },
        { taskId, executionId },
      );
      const snapshot = readSyncedTaskSnapshot(taskId, "bare-person-lease-projection.sqlite", bound.workspaceRevision);
      assert.deepEqual(snapshot.lease?.actor.executor, {
        kind: "agent",
        id: `runtime-session:${receipt.runtimeSessionId}`,
      });
    });
    await t.test(
      "unknown bogusField on repo.agentRuntime.spawn fails closed with unknown_field / invalid_runtime_spawn",
      async () => {
        const receipt = await spawnRpc({
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Reject bogus field",
          dispatchKey: "ingress-bogus",
          bogusField: true,
        });
        assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
        assert.equal(receipt.code, "unknown_field", JSON.stringify(receipt));
        await assert.rejects(
          host.spawnRuntime(
            repoId,
            {
              runtimeInstanceId: ingressDefinition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Reject bogus field directly",
              dispatchKey: "ingress-bogus-host",
              bogusField: true,
            },
            auth,
          ),
          { code: "invalid_runtime_spawn" },
        );
      },
    );
  } finally {
    await transport.stop();
    await host.close();
    removeTempRepository(parent);
  }
});
