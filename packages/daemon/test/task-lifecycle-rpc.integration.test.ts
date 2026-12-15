// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, cpSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTaskEventReader, makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { premiseReviewCommand } from "@harness-anything/application/queries";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { localUserDaemonEndpoint, mkdirSecurely } from "../src/daemon-host/client/local-daemon-target.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import {
  daemonProtocolCommands,
  canonicalRoot,
  daemonProtocolMethods,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { rosterRepo, auth } from "./daemon-host-recovery.fixture.ts";
import {
  registerSettledBootstrappedDaemonRepo,
  registerBootstrappedDaemonRepo,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { openGoldenBootstrappedRepoCell as openBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import net from "node:net";
import {
  INITIAL_SETTINGS_V1,
  isTaskEvent,
  writeRepositorySettingsFacet,
  REPLAY_TASK_GRAPH,
  assignmentRationale,
  type TaskAssignment,
  type TaskClaimScope,
  type TaskProjection,
  type AssignmentRelationLike,
  taskLifecycleWritePlan,
} from "@harness-anything/kernel";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import { researchPackage } from "./completion-command-source.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract";
import { readClaimableTasks } from "../src/daemon-host/task-claimable-read.ts";
import { readEntityAssignmentDirectory } from "../src/daemon-host/entity-assignment-directory.ts";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { serveKeycloak } from "./keycloak.fixtures.ts";
import { DatabaseSync } from "node:sqlite";
import { makeTaskQueryReadModel } from "../src/daemon-host/task-query-read.ts";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { initRepo as initRepo_3 } from "../../storage/test/store/task-event-store.fixtures.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";

async function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-rpc-")),
    userRoot = path.join(root, "user"),
    repoRoot = path.join(root, "repo"),
    repoId = "lifecycle-rpc";
  rosterRepo(repoRoot, repoId);
  await registerSettledBootstrappedDaemonRepo({ repoId, canonicalRoot: repoRoot, userRoot });
  const signIn = (person: string, tier: "viewer" | "contributor" | "maintainer") =>
    signInPolicyTestUser(userRoot, person, [repoId], tier);
  signIn("lifecycle-owner", "contributor");
  const host = await openDaemonHost({ daemonId: "lifecycle-rpc", userRoot, runtimeDiscover: () => [] });
  t.after(async () => {
    await host.close();
    removeTempRepository(root);
  });
  await host.attachmentsSettled();
  const transport = createUnixSocketTransportServer({
    daemonId: "lifecycle-rpc",
    socketPath: localUserDaemonEndpoint(userRoot, "lifecycle-rpc"),
    createProtocolServer: (authContext, emit, connectionId, signal) =>
      createJsonRpcProtocolServer({
        host,
        build: { commit: null },
        authContext: { ...authContext, connectionSignal: signal },
        sessionPrincipal: (method, params) => host.sessionPrincipal(authContext, method, params),
        emit,
        connectionId,
      }),
  });
  await transport.start();
  t.after(() => transport.stop());
  const run = (action: Readonly<Record<string, unknown>>) => {
      const { kind, ...payload } = action,
        descriptor = daemonProtocolCommands.find(
          (command) => ("actionKind" in command ? command.actionKind : command.id) === kind,
        );
      assert.ok(descriptor, `Missing command descriptor for ${String(kind)}`);
      return requestDaemonJsonRpcAt(
        transport.endpoint,
        descriptor.method,
        {
          repo: { repoId },
          payload: ["repo.task.run", "repo.task.read", "repo.trace.read"].includes(descriptor.method)
            ? { action }
            : payload,
        },
        5_000,
        30_000,
      );
    },
    events = () => makeTaskEventReader({ repoId, rootDir: repoRoot }).read(),
    applied = async (action: Readonly<Record<string, unknown>>) => {
      const result = await run(action);
      assert.equal(result.outcome, "applied", JSON.stringify(result));
      return result;
    },
    denied = async (action: Readonly<Record<string, unknown>>, person = "lifecycle-reader") => {
      const before = events().revision;
      signIn(person, "viewer");
      const result = await run(action);
      assert.equal(result.outcome, "op_rejected", JSON.stringify(result));
      assert.equal(result.code, "authorization_denied", JSON.stringify(result));
      assert.equal(events().revision, before, "an unauthorized RPC must publish no event");
      t.diagnostic(JSON.stringify({ intent: action, denied: result.code, revision: before }));
      signIn("lifecycle-owner", "contributor");
    },
    published = async (opId: unknown) => {
      const receipt = await run({
        kind: "receipt-show",
        opId,
        waitFor: ["git_verified", "worktree_visible"],
        timeoutMs: 5_000,
      });
      assert.equal((receipt.wait as { state?: string } | undefined)?.state, "satisfied", JSON.stringify(receipt));
    };
  return { repoRoot, signIn, run, applied, denied, events, published };
}

test("real daemon RPC unblocks, replans, cancels and reinstates through the shared transition action", async (t) => {
  const f = await fixture(t),
    taskId = "task-rpc-transition",
    created = await f.applied({ kind: "task-create", taskId, title: "RPC transitions" });
  await f.published(created.opId);
  await f.applied({ kind: "task-transition", taskId, status: "blocked", reason: "Wait for an external dependency." });

  for (const [status, reason] of [
    ["active", undefined],
    ["planned", "Return this unleased task to the backlog."],
    ["cancelled", "The planned work is no longer needed."],
    ["planned", "Restore the task cancelled in error."],
  ] as const) {
    const action = { kind: "task-transition", taskId, status, ...(reason ? { reason } : {}) };
    await f.denied(action);
    const result = await f.applied(action),
      event = f.events().events.find(({ opId }) => opId === result.opId);
    assert.equal(event?.type, "task_transitioned", JSON.stringify(event));
    if (event?.type !== "task_transitioned") throw new Error("RPC transition event missing");
    assert.equal(event.payload.task.status, status);
    assert.equal(event.payload.task.currentNode, "implementation");
    t.diagnostic(JSON.stringify({ status, event: event.type, outcome: result.outcome }));
  }

  for (const status of ["in_review", "done"] as const) {
    const result = await f.run({ kind: "task-transition", taskId, status, reason: "Cannot bypass the review cut." });
    assert.equal(result.code, "invalid_transition", JSON.stringify(result));
  }
  const submitted = await f.run({ kind: "task-transition", taskId, status: "submitted" });
  assert.equal(submitted.code, "invalid_request", JSON.stringify(submitted));
  for (const status of ["planned", "cancelled"] as const) {
    await f.applied({ kind: "task-transition", taskId, status: "blocked" });
    const result = await f.run({ kind: "task-transition", taskId, status });
    assert.equal(result.code, "missing_field", JSON.stringify(result));
    assert.match(String(result.rejectionExplanation), /auditable reason/u);
    await f.applied({ kind: "task-transition", taskId, status: "active" });
  }
});

test("real daemon RPC review-return uses owner rework and retains policy and owner checks", async (t) => {
  const f = await fixture(t),
    taskId = "task-rpc-rework",
    executionId = "execution-rpc-rework",
    created = await f.applied({ kind: "task-create", taskId, title: "RPC owner rework" }),
    packagePath = String(created.packagePath);
  await f.published(created.opId);
  await realizeTaskPlanFixture(f.repoRoot, packagePath, (planPath) =>
    f.applied({ kind: "doc-submit", paths: [planPath] }),
  );
  const started = await f.applied({ kind: "task-start", taskId, executionId });
  await f.published(started.opId);
  writeFileSync(path.join(f.repoRoot, "README.md"), "# RPC lifecycle delivery\n");
  for (const args of [
    ["add", "README.md"],
    ["commit", "-qm", "fixture delivery"],
  ])
    execFileSync("git", args, { cwd: f.repoRoot, stdio: "pipe", windowsHide: true });
  const closeout = path.join(f.repoRoot, "harness", packagePath, "closeout.md");
  mkdirSync(path.dirname(closeout), { recursive: true });
  writeFileSync(
    closeout,
    "# Closeout\n\n## Summary\n\nRPC lifecycle delivery.\n\n## Verification\n\nReal socket assertions.\n\n" +
      "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nShared lifecycle ingress.\n",
  );
  const submitted = await f.applied({ kind: "task-submit", taskId, executionId });
  await f.published(submitted.opId);
  const action = { kind: "task-rework", taskId, executionId, reason: "Return this submitted cut for another pass." };
  await f.denied(action);
  const ownerWithoutGrant = await f.run(action);
  assert.equal(ownerWithoutGrant.code, "authorization_denied", JSON.stringify(ownerWithoutGrant));
  const before = f.events().revision;
  f.signIn("lifecycle-foreign-maintainer", "maintainer");
  const foreign = await f.run(action);
  assert.equal(foreign.code, "invalid_proof", JSON.stringify(foreign));
  assert.equal(f.events().revision, before);
  f.signIn("lifecycle-owner", "maintainer");
  const returned = await f.applied(action),
    event = f.events().events.find(({ opId }) => opId === returned.opId);
  assert.equal(event?.type, "submission_returned", JSON.stringify(event));
  if (event?.type !== "submission_returned") throw new Error("RPC rework event missing");
  assert.equal(event.payload.task.status, "active");
  assert.equal(event.payload.task.currentNode, "implementation");
  assert.equal(event.payload.task.iteration, 1);
  assert.equal(event.payload.execution.state, "changes_requested");
  t.diagnostic(JSON.stringify({ intent: "review-return", event: event.type, outcome: returned.outcome }));
});

test("owner rework past the rework budget requires a premise review recorded after the last return", async (t) => {
  const f = await fixture(t),
    taskId = "task-rpc-premise",
    created = await f.applied({ kind: "task-create", taskId, title: "RPC premise review" }),
    packagePath = String(created.packagePath);
  await f.published(created.opId);
  await realizeTaskPlanFixture(f.repoRoot, packagePath, (planPath) =>
    f.applied({ kind: "doc-submit", paths: [planPath] }),
  );
  f.signIn("lifecycle-owner", "maintainer");
  const submitRound = async (round: number) => {
      const executionId = `execution-rpc-premise-${String(round)}`,
        started = await f.applied({ kind: "task-start", taskId, executionId });
      await f.published(started.opId);
      writeFileSync(path.join(f.repoRoot, "README.md"), `# Premise round ${String(round)}\n`);
      for (const args of [
        ["add", "README.md"],
        ["commit", "-qm", `premise round ${String(round)}`],
      ])
        execFileSync("git", args, { cwd: f.repoRoot, stdio: "pipe", windowsHide: true });
      const closeout = path.join(f.repoRoot, "harness", packagePath, "closeout.md");
      mkdirSync(path.dirname(closeout), { recursive: true });
      writeFileSync(
        closeout,
        `# Closeout\n\n## Summary\n\nRound ${String(round)}.\n\n## Verification\n\nSocket assertions.\n\n` +
          "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nShared rework ingress.\n",
      );
      const submitted = await f.applied({ kind: "task-submit", taskId, executionId });
      await f.published(submitted.opId);
      return executionId;
    },
    rework = (executionId: string) =>
      f.run({ kind: "task-rework", taskId, executionId, reason: "Return the cut once more." }),
    premise = (conclusion: string) =>
      f.applied({
        kind: "fact-record",
        taskId,
        statement:
          "restart: only if the attach pause is measured first. alternative: schedule upgrades off-peak. " +
          `sunk-cost: three rounds spent; not a reason. conclusion: ${conclusion}`,
        evidenceSource: "review:premise",
        confidence: "medium",
        memoryClass: "episodic",
        memoryTags: [],
      });

  // Up to the repository rework budget, and the one owner return its exhaustion asks for, the
  // owner returns cuts unasked.
  const shown = await f.run({ kind: "task-show", taskId }),
    budget = (JSON.parse(String(shown.evidence)) as { returnBudget: number }).returnBudget;
  for (let round = 0; round <= budget; round += 1) {
    const executionId = await submitRound(round);
    // A premise review written before the latest returns does not cover the round after them.
    if (round === budget - 1) await premise("continue");
    const returned = await rework(executionId);
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
  }
  const pastBudget = await submitRound(budget + 1);
  const before = f.events().revision;
  const refused = await rework(pastBudget);
  assert.equal(refused.code, "premise_review_required", JSON.stringify(refused));
  assert.match(JSON.stringify(refused), /ha fact record --task task-rpc-premise --source review:premise/u);
  const refusalHint = (receipt: Readonly<Record<string, unknown>>) =>
    String((receipt.diagnostic as { readonly expectation?: unknown } | undefined)?.expectation ?? "");
  assert.ok(
    refusalHint(refused).includes(premiseReviewCommand(taskId)),
    `the refusal hint must print the exact command: ${JSON.stringify(refused)}`,
  );
  assert.equal(f.events().revision, before, "a refused return publishes no event");

  // The command the refusal prints is a template; recorded unedited it answers none of the questions.
  const printed = /--statement \\?"(.*?)\\?"/u.exec(
    String((refused.nextActions as readonly string[] | undefined)?.[0] ?? JSON.stringify(refused)),
  )?.[1];
  assert.ok(printed?.includes("conclusion: continue|narrow|stop"), JSON.stringify(refused));
  await f.applied({
    kind: "fact-record",
    taskId,
    statement: printed,
    evidenceSource: "review:premise",
    confidence: "medium",
    memoryClass: "episodic",
    memoryTags: [],
  });
  const templated = await rework(pastBudget);
  assert.equal(templated.code, "premise_review_required", JSON.stringify(templated));
  assert.ok(
    refusalHint(templated).includes("is missing restart, alternative, sunk-cost, conclusion"),
    `an unparsable premise Fact must name its missing labels: ${JSON.stringify(templated)}`,
  );

  await premise("stop");
  const stopped = await rework(pastBudget);
  assert.equal(stopped.code, "premise_review_stop", JSON.stringify(stopped));

  await premise("narrow");
  const returned = await rework(pastBudget),
    event = f.events().events.find(({ opId }) => opId === returned.opId);
  assert.equal(returned.outcome, "applied", JSON.stringify(returned));
  assert.equal(event?.type, "submission_returned", JSON.stringify(event));
  t.diagnostic(JSON.stringify({ refused: refused.code, stopped: stopped.code, returned: returned.outcome }));
});

describe("task-witness-rpc", () => {
  const method = "repo.task.witness.run";
  const script = `import {readFileSync} from 'node:fs';
  const input = JSON.parse(readFileSync(JSON.parse(process.env.HA_PRESET_INPUT).witnessInput, 'utf8'));
  const artifact = input.subjects.find(s => s.path.endsWith('/experiment.json'));
  const metadata = JSON.parse(readFileSync(artifact.file, 'utf8'));
  if (metadata.seed !== 42) throw new Error('Mutable workspace was read instead of submitted bytes');
  console.log(JSON.stringify({schema:'preset-script-result/v1',produces:[{capabilityId:'completion-witness',payload:{
  result:input.gateId === 'version-pinned' ? 'pass' : 'fail',subjects:input.subjects.map(({file,...s})=>s),
  predicateType:'research/version-pinned/v1',predicate:metadata,diagnostic:'Frozen artifact seed checked by HA'}}]}));`;

  test("real host RPC runs only the declared gate, rejects forged results and unauthorized requests, and fences concurrent claims", async () => {
    assert.ok(
      daemonProtocolMethods.some((entry) => entry.method === method),
      "completion source request must be advertised",
    );
    const root = mkdtempSync(path.join(tmpdir(), "ha-witness-rpc-")),
      ledger = path.join(root, "harness"),
      userRoot = path.join(root, "user"),
      repoId = workspaceId("witness-rpc"),
      taskId = "task-rpc-artifacts",
      executionId = "exe-rpc-artifacts",
      request = { taskId, executionId, gateId: "version-pinned" },
      worker = withPolicyGroup(
        { actor: { principal: { personId: "writer" }, executor: null }, source: "local" as const },
        "admin",
      );
    let crashOnSubmit = false;
    const taskEvents = () =>
      makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.filter(isTaskEvent)
        .filter((event) => event.taskId === taskId);
    initRepo(root);
    git(root, "branch", "-M", "main");
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\nsource/\nuser/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "test: fixture exclusions");
    mkdirSync(ledger);
    initRepo(ledger);
    const source = researchPackage(root, script),
      assets = path.join(root, "verticals/research");
    cpSync(new URL("../../preset/assets/software-coding", import.meta.url), assets, { recursive: true });
    const manifestPath = path.join(source, "preset.json"),
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")),
      verticalPath = path.join(assets, "vertical.json"),
      vertical = JSON.parse(readFileSync(verticalPath, "utf8"));
    manifest.completion.gates["second-check"] = { ...manifest.completion.gates["version-pinned"] };
    manifest.profiles[0].completionGates.push("second-check");
    vertical.id = "research/experiments";
    vertical.completion = manifest.completion;
    manifest.vertical = vertical.id;
    delete manifest.completion;
    writeFileSync(verticalPath, JSON.stringify(vertical));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    cpSync(source, path.join(assets, "presets/research-checks"), { recursive: true });
    writeFileSync(
      path.join(ledger, "harness.yaml"),
      writeRepositorySettingsFacet(
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings: {}\n",
        {
          ...INITIAL_SETTINGS_V1,
          defaultVertical: vertical.id,
          defaultPreset: "research-checks",
          defaultProfile: "experiment",
        },
      ),
    );
    const cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "witness-rpc-seed",
      killpoint: (point) => {
        if (
          crashOnSubmit &&
          point === "after_store_commit" &&
          taskEvents().some((event) => event.type === "execution_submitted")
        ) {
          crashOnSubmit = false;
          throw new Error("Fixture response loss after submitted cut, before source invocation");
        }
      },
    });
    const applied = async (action: Record<string, unknown> & { kind: string }) => {
      const receipt = await cell.run(action, worker);
      assert.ok(
        receipt.outcome === "applied" || (receipt.outcome === "pending" && receipt.acceptance !== null),
        JSON.stringify(receipt),
      );
      if (receipt.acceptance !== null) await waitForFixturePublication(cell, receipt.opId, worker);
      console.log("WITNESS_RPC_SETUP=" + action.kind);
      return receipt;
    };
    try {
      await applied({ kind: "preset-install", packageSource: source });
      const created = await applied({
          kind: "task-create",
          taskId,
          title: "RPC artifact check",
          presetId: "research-checks",
          profileId: "experiment",
          riskTier: "low",
        }),
        packagePath = String((created as { packagePath?: string }).packagePath);
      await realizeTaskPlanFixture(
        root,
        packagePath,
        (p) => applied({ kind: "doc-submit", paths: [p] }),
        "RPC artifact check",
      );
      await applied({ kind: "task-start", taskId, executionId });
      mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), '{"seed":42}\n');
      writeFileSync(
        path.join(ledger, packagePath, "closeout.md"),
        "## Summary\nRPC fixture.\n## Verification\nFrozen artifact check.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nDeclared source.\n",
      );
      await applied({ kind: "doc-submit", taskId });
      crashOnSubmit = true;
      const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, worker);
      assert.equal(submitted.code, "publication_indeterminate", JSON.stringify(submitted));
      // A caller cannot replace submitted artifact bytes through its workspace.
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), '{"seed":"mutable"}\n');
    } finally {
      await cell.close();
    }
    console.log("WITNESS_RPC_SETUP=cell-closed");
    registerBootstrappedDaemonRepo({
      canonicalRoot: root,
      repoId,
      userRoot,
      mode: "remote-center",
      createConvenienceLinks: false,
    });
    signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
    const host = await openDaemonHost({ daemonId: "witness-rpc", userRoot }),
      socketPath = localUserDaemonEndpoint(userRoot, "witness-rpc"),
      listener = net.createServer((socket) =>
        serveJsonRpcStream({
          input: socket,
          output: socket,
          transportKind: "unix-socket",
          authContext: auth,
          createProtocolServer: (authContext, emit, connectionId, signal) =>
            createJsonRpcProtocolServer({
              host,
              build: daemonBuildStamp(),
              authContext: { ...authContext, connectionSignal: signal },
              sessionPrincipal: (method, params) => host.sessionPrincipal(authContext, method, params),
              emit,
              connectionId,
            }),
        }),
      ),
      reader = makeTaskEventReader({ repoId, rootDir: root }),
      events = () =>
        reader
          .read()
          .events.filter(isTaskEvent)
          .filter((event) => event.taskId === taskId),
      rpc = (payload: Record<string, unknown>) =>
        requestDaemonJsonRpcAt(socketPath, method, { repo: { repoId }, payload }, 1_000, 30_000);
    try {
      console.log("WITNESS_RPC_SETUP=host-opened");
      await host.attachmentsSettled();
      console.log("WITNESS_RPC_SETUP=attached");
      if (process.platform !== "win32") mkdirSecurely(path.dirname(socketPath));
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(socketPath, resolve);
      });
      const hello = await requestDaemonJsonRpcAt(
        socketPath,
        "protocol.hello",
        { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
        1_000,
        30_000,
      );
      assert.ok(Array.isArray(hello.methods) && hello.methods.includes(method));
      assert.equal(events().filter((event) => event.type === "completion_gate_verified").length, 0);
      assert.equal(
        events().findLast((event) => event.type === "execution_submitted")?.payload.execution.state,
        "submitted",
      );
      for (const forged of [
        { result: "pass" },
        { evidence: {} },
        { witnessId: "forged" },
        { claimFence: 1 },
        { command: "echo pass" },
      ]) {
        const rejected = await rpc({ ...request, ...forged });
        assert.equal(rejected.ok, false, JSON.stringify(rejected));
        assert.equal(rejected.code, "unknown_field");
        assert.equal(rejected.outcome, "op_rejected");
      }
      signInPolicyTestUser(userRoot, "viewer", [repoId], "viewer");
      const denied = await rpc(request);
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.code, "authorization_denied");
      assert.equal(events().filter((event) => event.type === "gate_run_changed").length, 0);
      signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
      for (const invalid of [
        { ...request, executionId: "exe-stale" },
        { ...request, gateId: "not-declared" },
      ]) {
        const rejected = await rpc(invalid);
        assert.equal(rejected.ok, false, JSON.stringify(rejected));
        assert.equal(rejected.code, invalid.executionId === "exe-stale" ? "gate_run_stale" : "invalid_command");
      }
      const pair = await Promise.all([rpc(request), rpc(request)]);
      for (const result of pair) assert.equal(result.ok, true, JSON.stringify(result));
      const result = await rpc(request),
        witness = result.witness as Record<string, unknown>;
      assert.equal(witness.result, "pass", JSON.stringify(result));
      assert.equal(typeof witness.witnessId, "string");
      assert.equal(witness.diagnostic, "Frozen artifact seed checked by HA");
      const verified = events().filter((event) => event.type === "completion_gate_verified");
      assert.equal(verified.length, 1);
      assert.equal(events().filter((event) => event.type === "gate_run_changed").length, 1);
      assert.equal(verified[0]!.payload.witness.witnessId, witness.witnessId);
      assert.equal(verified[0]!.actor.executor?.id, "completion-source:research/anchor-check");
      assert.equal(verified[0]!.payload.execution.gateRuns.length, 1);
      const failed = await rpc({ ...request, gateId: "second-check" });
      assert.equal(failed.ok, true, JSON.stringify(failed));
      assert.equal((failed.witness as Record<string, unknown>).result, "fail");
      assert.equal(events().filter((event) => event.type === "completion_gate_verified").length, 2);
      console.log("WITNESS_RPC_RESULTS=" + JSON.stringify({ denied, pair, result, failed }));
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
      console.log("WITNESS_RPC_SETUP=closing-host");
      await host.close();
      console.log("WITNESS_RPC_SETUP=closed-host");
      await reader.drain();
      removeTempRepository(root);
    }
  });
});

describe("task-claimable", () => {
  const now = "2026-10-03T12:00:00.000Z",
    expiresAt = "2026-10-04T12:00:00.000Z";
  function row(taskId: string, assignment: TaskAssignment | null): ReturnType<TaskProjection["list"]>["rows"][number] {
    return {
      taskId,
      packagePath: `tasks/${taskId}`,
      generation: "v1",
      workspaceRevision: 1,
      createdAt: now,
      updatedAt: now,
      snapshot: {
        ...emptyTaskLifecycleSnapshot(),
        revision: 1,
        task: {
          schema: "task/v2",
          taskId,
          title: taskId,
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 1,
          createdBy: { principal: { personId: "owner" }, executor: null },
          completionGateIds: [],
          presetSnapshotDigest: null,
          pinned: false,
          packageDisposition: "active",
          assignment,
        },
      },
    };
  }

  function assignmentRelation(taskId: string, assignment: TaskAssignment | null): AssignmentRelationLike | null {
    if (!assignment) return null;
    const assignee = assignment.assignee;
    return {
      sourceRef: `task/${taskId}`,
      targetRef:
        assignee.kind === "team"
          ? `team/${assignee.teamId}`
          : assignee.kind === "node"
            ? `node/${assignee.nodeId}`
            : assignee.nodeId
              ? `node/${assignee.nodeId}`
              : `person/${assignee.personId}`,
      relationType: "assigned-to",
      state: "active",
      rationale: assignmentRationale(assignment.expiresAt),
    };
  }

  test("fresh claimable query applies three scopes, live membership, task permission and lease without writes", async (t) => {
    const realm = await serveKeycloak();
    t.after(() => realm.close());
    realm.keycloak.account("owner");
    const adapter = new KeycloakPolicyAdapter({
      url: realm.url,
      realm: "harness",
      resourceServerClientId: "harness-center",
    });
    await adapter.syncBasePolicy("center-token");
    await adapter.createTeam("center-token", "Builders");
    const team = (await adapter.readTeams("center-token"))[0]!,
      userId = (await adapter.findUserId("center-token", "owner"))!;
    await adapter.setTeamMember("center-token", team.id, userId, true);
    realm.keycloak.permit("owner", "repo", ["task-start", "task-assign"]);
    const rows = [
        row("task-node", { assignee: { kind: "person", personId: "owner", nodeId: "node-a" }, expiresAt }),
        row("task-other-node", { assignee: { kind: "person", personId: "owner", nodeId: "node-b" }, expiresAt }),
        row("task-person", { assignee: { kind: "person", personId: "owner" }, expiresAt }),
        row("task-team", { assignee: { kind: "team", teamId: team.id }, expiresAt }),
        row("task-free", null),
        row("task-expired", { assignee: { kind: "person", personId: "someone-else" }, expiresAt: now }),
      ],
      assignments = rows.flatMap((entry) => {
        const task = entry.snapshot.task;
        const relation = task ? assignmentRelation(task.taskId, task.assignment) : null;
        return relation ? [relation] : [];
      });
    const binding = {
        actor: { principal: { personId: "owner" }, executor: null },
        source: { kind: "node", nodeId: "node-a" } as const,
        identityAuthorization: {
          session: {
            provider: adapter,
            personId: "owner",
            accessToken: "token-owner",
            url: realm.url,
            realm: "harness",
            clientId: "harness-center",
          },
          center: async () => ({
            provider: adapter,
            url: realm.url,
            realm: "harness",
            clientId: "harness-center",
            accessToken: "center-token",
          }),
        },
      },
      page = async () => ({ status: "ready" as const, rows, watermark: 1, sourceRevision: 1, warnings: [] }),
      query = (scope: TaskClaimScope = INITIAL_SETTINGS_V1.fleet.claim.scope as TaskClaimScope) =>
        readClaimableTasks({
          repoId: "repo",
          binding,
          now,
          page,
          readAssignments: async () => assignments,
          settings: { ...INITIAL_SETTINGS_V1, fleet: { ...INITIAL_SETTINGS_V1.fleet, claim: { scope } } },
        }),
      before = JSON.stringify(rows),
      writes = realm.keycloak.writes.length;
    assert.deepEqual(
      (await query()).tasks.map((task) => task.taskId),
      ["task-node"],
    );
    assert.deepEqual(
      (await query("reserved")).tasks.map((task) => task.taskId),
      ["task-node", "task-person", "task-team"],
    );
    assert.deepEqual(
      (await query("startable")).tasks.map((task) => task.taskId),
      ["task-node", "task-person", "task-team", "task-expired", "task-free"],
    );
    assert.equal(JSON.stringify(rows), before);
    const directory = await readEntityAssignmentDirectory("repo", "task/task-node", binding);
    assert.ok(directory.people.some((person) => person.personId === "owner"));
    for (const session of [undefined, { ...binding.identityAuthorization.session, personId: "someone-else" }]) {
      await assert.rejects(
        readEntityAssignmentDirectory("repo", "task/task-node", {
          ...binding,
          identityAuthorization: { ...binding.identityAuthorization, session },
        }),
        { code: "authorization_denied" },
      );
    }
    assert.deepEqual(realm.keycloak.writes.slice(writes), [], "user-session reads do not issue admin writes");
    realm.keycloak.revoke("owner", "repo", ["task-assign"]);
    await assert.rejects(readEntityAssignmentDirectory("repo", "task/task-node", binding), {
      code: "authorization_denied",
    });
    const free = rows.find((entry) => entry.taskId === "task-free")!;
    rows[rows.indexOf(free)] = {
      ...free,
      snapshot: {
        ...free.snapshot,
        lease: {
          schema: "lease/v1",
          taskId: free.taskId,
          executionId: "held-execution",
          actor: binding.actor,
          source: binding.source,
          phase: "held",
          expiresAt,
          ttlMs: 86400000,
          version: 1,
        },
      },
    };
    assert.equal(
      (await query("startable")).tasks.some((task) => task.taskId === free.taskId),
      false,
    );
    await adapter.setTeamMember("center-token", team.id, userId, false);
    assert.deepEqual(
      (await query("reserved")).tasks.map((task) => task.taskId),
      ["task-node", "task-person"],
    );
    realm.keycloak.revoke("owner", "repo", ["task-start"]);
    await assert.rejects(query(), { code: "authorization_denied" });
    await adapter.writeGrant(
      "center-token",
      { groupId: "contributor", resource: "repo:task/task-node", userIds: [userId] },
      ["task-start"],
    );
    assert.deepEqual(
      (await query("startable")).tasks.map((task) => task.taskId),
      ["task-node"],
    );
    await assert.rejects(
      readClaimableTasks({
        repoId: "repo",
        binding: { ...binding, source: "local" },
        now,
        page,
        readAssignments: async () => assignments,
        settings: INITIAL_SETTINGS_V1,
      }),
      { code: "authentication_required" },
    );
    await realm.close();
    await assert.rejects(query());
  });

  test("live node authorization reads claim candidates under all configured scopes", { timeout: 60_000 }, async (t) => {
    const { fleetNodeClaimFixture } = await import("./fleet-node-claim.fixtures.ts");
    const f = await fleetNodeClaimFixture(t);
    const query = (nodeId = "node-one") =>
      f.host.read("lease-repo", "repo.tasks.claimable", {}, f.owners.auth({ nodeId }));
    const revisions = new Map<string, number>();
    for (const suffix of ["named", "person", "free"]) {
      const created = await f.command("node-one", { kind: "task-create", taskId: `task-${suffix}`, title: suffix });
      assert.equal(created.outcome, "applied");
      revisions.set(`task-${suffix}`, Number(created.receipt?.projection?.revision ?? created.revision ?? 1));
    }
    for (const [suffix, target] of [
      ["named", { nodeId: "node-one" }],
      ["person", { personId: "person-one" }],
    ] as const) {
      const assigned = await f.command("node-one", {
        kind: "task-assign",
        taskId: `task-${suffix}`,
        expectedVersion: revisions.get(`task-${suffix}`),
        ...target,
      });
      assert.equal(assigned.outcome, "applied");
    }
    const ids = (result: Record<string, unknown>) => (result.tasks as { taskId: string }[]).map((task) => task.taskId);
    assert.deepEqual(ids(await query()), ["task-named"]);
    assert.deepEqual(ids(await query("node-two")), []);
    for (const [scope, expected] of [
      ["reserved", ["task-named", "task-person"]],
      ["startable", ["task-named", "task-person", "task-free"]],
    ] as const) {
      const changed = await f.command("node-one", { kind: "settings-update", fleetClaimScope: scope });
      assert.equal(changed.outcome, "applied", JSON.stringify(changed));
      const before = f.eventCount();
      assert.deepEqual(ids(await query()), expected);
      assert.equal(f.eventCount(), before, "candidate reads append no accepted write");
    }
    assert.equal((await f.command("center-node", { kind: "task-start", taskId: "task-free" })).outcome, "applied");
    assert.deepEqual(ids(await query()), ["task-named", "task-person"]);
    f.owners.keycloak.revoke("person-one", "lease-repo", ["task-start"]);
    await assert.rejects(query(), /permission|denied/i);
  });

  test(
    "task assignment uses the source revision for its first CAS and the relation revision thereafter",
    { timeout: 60_000 },
    async (t) => {
      const { fleetNodeClaimFixture } = await import("./fleet-node-claim.fixtures.ts");
      const { localAuthFixture } = await import("./fleet-runtime-recovery.fixtures.ts");
      const f = await fleetNodeClaimFixture(t);
      const taskId = "task-show-version";
      assert.equal(
        (await f.command("node-one", { kind: "task-create", taskId, title: "expected version visibility" })).outcome,
        "applied",
      );
      // task-show is a center read, not a fleet-forwardable write, so the node reads it off the host.
      const shown = (await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture())) as {
        readonly revision: number;
        readonly expectedVersion?: number;
        readonly evidence: string;
      };
      const snapshot = JSON.parse(shown.evidence) as { readonly revision: number };
      // The receipt states the task's own projection revision at the top level — the exact value
      // --expected-version validates — and it is not the ledger cut sitting beside it.
      assert.equal(shown.expectedVersion, snapshot.revision);
      assert.equal(shown.expectedVersion, shown.revision);
      t.diagnostic(
        `task-show ${taskId}: revision=${String(shown.revision)} (task CAS revision) ` +
          `expectedVersion=${String(shown.expectedVersion)} (task projection revision)`,
      );
      const assigned = await f.command("node-one", {
        kind: "task-assign",
        taskId,
        expectedVersion: shown.expectedVersion,
        nodeId: "node-one",
      });
      assert.equal(assigned.outcome, "applied");
      const stale = await f.command("node-one", {
        kind: "task-assign",
        taskId,
        expectedVersion: shown.expectedVersion,
        nodeId: "node-two",
      });
      assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
      assert.equal(stale.code, "revision_conflict", JSON.stringify(stale));
      t.diagnostic(
        `first assignment used source revision ${String(shown.expectedVersion)}; repeated source fence rejected after relation revision ${String(assigned.revision)}`,
      );
      // A stale fence is this command's own verdict: the center keeps serving every edge.
      const repo = f.host.status().repos.find((row) => row.repoId === "lease-repo");
      t.diagnostic(`center after stale task-assign: ${JSON.stringify(repo)}`);
      assert.equal(repo?.state, "attached", JSON.stringify(repo));
      assert.equal(repo?.causeClass, null, JSON.stringify(repo));
      const next = await f.command("node-one", {
        kind: "task-create",
        taskId: "task-after-stale",
        title: "after stale",
      });
      assert.equal(next.outcome, "applied", JSON.stringify(next));
    },
  );

  test(
    "repo.tasks.claimable and readNodeAutoClaimCandidates exclude depends-on and awaits blocked tasks until resolved",
    { timeout: 60_000 },
    async (t) => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const path = await import("node:path");
      const { fleetNodeClaimFixture } = await import("./fleet-node-claim.fixtures.ts");
      const { localAuthFixture } = await import("./fleet-runtime-recovery.fixtures.ts");
      const { waitForFleetPublication } = await import("./fleet-store.fixture.ts");
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
      const localAuth = localAuthFixture();
      const vertical = await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuth);
      assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));

      const createAndAssign = async (
        taskId: string,
        extraCreate: Record<string, unknown> = {},
      ): Promise<{ readonly packagePath: string }> => {
        const created = await f.command("node-one", { kind: "task-create", taskId, title: taskId, ...extraCreate });
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const shown = await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuth);
        const snapshot = JSON.parse(String(shown.evidence)) as { readonly revision: number };
        const assigned = await f.command("node-one", {
          kind: "task-assign",
          taskId,
          expectedVersion: snapshot.revision,
          nodeId: "node-one",
        });
        assert.equal(assigned.outcome, "applied", JSON.stringify(assigned));
        return { packagePath: String((created.receipt as Record<string, unknown>).packagePath) };
      };

      const upstream = await createAndAssign("task-upstream", { presetId: "docs-task", riskTier: "low" });
      await createAndAssign("task-downstream");
      await createAndAssign("task-awaits");

      const depEdge = await f.command("node-one", {
        kind: "relation-relate",
        sourceRef: "task/task-downstream",
        targetRef: "task/task-upstream",
        relationType: "depends-on",
        rationale: "downstream waits for upstream",
        expectedVersion: 0,
      });
      assert.equal(depEdge.outcome, "applied", JSON.stringify(depEdge));

      const awaitsEdge = await f.command("node-one", {
        kind: "relation-relate",
        sourceRef: "task/task-awaits",
        targetRef: "person/person-one",
        relationType: "awaits",
        rationale: "acceptance: confirm prerequisite",
        expectedVersion: 0,
      });
      assert.equal(awaitsEdge.outcome, "applied", JSON.stringify(awaitsEdge));

      const readClaimableIds = async () => {
        const claimable = (await f.host.read(
          "lease-repo",
          "repo.tasks.claimable",
          {},
          f.owners.auth({ nodeId: "node-one" }),
        )) as { readonly tasks: readonly { readonly taskId: string }[] };
        return claimable.tasks.map((task) => task.taskId);
      };
      const readAutoClaimIds = async () => {
        const autoClaim = await f.host.readNodeAutoClaimCandidates("lease-repo", f.owners.auth({ nodeId: "node-one" }));
        return autoClaim.candidates.map((candidate) => candidate.taskId);
      };

      // Both claimable and autoClaimCandidates see only unblocked task-upstream while downstream & awaits are blocked.
      assert.deepEqual(await readClaimableIds(), ["task-upstream"]);
      assert.deepEqual(await readAutoClaimIds(), ["task-upstream"]);

      // Start upstream -> upstream becomes active/leased; downstream remains blocked!
      const started = await f.command("node-one", {
        kind: "task-start",
        taskId: "task-upstream",
        executionId: "exe-upstream",
      });
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      assert.deepEqual(await readClaimableIds(), []);
      assert.deepEqual(await readAutoClaimIds(), []);

      // Complete upstream (low-risk docs-task auto-completes to done on task-submit).
      const upstreamKey = upstream.packagePath.replace(/^harness\//u, "");
      mkdirSync(path.join(f.repo, "harness", upstreamKey, "artifacts"), { recursive: true });
      writeFileSync(
        path.join(f.repo, "harness", upstreamKey, "artifacts", "deliverable.md"),
        "# Upstream Deliverable\nDone.\n",
      );
      writeFileSync(
        path.join(f.repo, "harness", upstreamKey, "closeout.md"),
        "## Summary\nUpstream done.\n## Verification\nVerified.\n",
      );
      const synced = await f.host.run(
        "lease-repo",
        {
          kind: "doc-submit",
          paths: [`${upstreamKey}/artifacts/deliverable.md`, `${upstreamKey}/closeout.md`],
        },
        localAuth,
      );
      assert.equal(synced.outcome, "applied", JSON.stringify(synced));
      if (synced.opId) await waitForFleetPublication(f.host, "lease-repo", String(synced.opId), localAuth);
      const submitted = await f.command("node-one", {
        kind: "task-submit",
        taskId: "task-upstream",
        executionId: "exe-upstream",
      });
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

      const upstreamShown = await f.host.run("lease-repo", { kind: "task-show", taskId: "task-upstream" }, localAuth);
      assert.equal(JSON.parse(String(upstreamShown.evidence)).task.status, "done");

      // Once upstream is done, downstream immediately unlocks; awaits remains blocked.
      assert.deepEqual(await readClaimableIds(), ["task-downstream"]);
      assert.deepEqual(await readAutoClaimIds(), ["task-downstream"]);

      // Retire awaits edge -> task-awaits unlocks as well.
      const graph = (await f.host.read(
        "lease-repo",
        "repo.triadic.relationGraph",
        { entity: "task/task-awaits" },
        localAuth,
      )) as {
        readonly edges: readonly {
          readonly relationId: string;
          readonly relationType: string;
          readonly workspaceRevision: number | null;
        }[];
      };
      const awaitsRow = graph.edges.find((edge) => edge.relationType === "awaits");
      assert.ok(awaitsRow, JSON.stringify(graph));
      const answered = await f.command("node-one", {
        kind: "relation-unrelate",
        relationId: awaitsRow.relationId,
        reason: "confirmed",
        expectedVersion: awaitsRow.workspaceRevision ?? 1,
      });
      assert.equal(answered.outcome, "applied", JSON.stringify(answered));

      assert.deepEqual([...(await readClaimableIds())].sort(), ["task-awaits", "task-downstream"]);
      assert.deepEqual([...(await readAutoClaimIds())].sort(), ["task-awaits", "task-downstream"]);
    },
  );
});

describe("task-projection-cache-upgrade", () => {
  const oldSnapshotSchemaVersion = 37;

  /**
   * The cache version that shipped version-38's snapshot-key removal without raising the constant:
   * such a cache announces 38 while its rows still carry `codeDocWitnesses`. Every read isolated them,
   * so the board served a fraction of the ledger (2026-10-25: 92 of 4,469).
   */
  const releasedSnapshotSchemaVersion = 38;

  test("a schema-38 cache carrying the retired snapshot key serves its rows without a replay", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo_3(rootDir);
      const taskId = "task-cache-upgrade-38",
        eventStore = makeTaskEventStore({ repoId: "projection-cache-upgrade-38", rootDir }),
        events = lifecycleFixture({ taskId }).events.map((event) => ({
          ...event,
          payload: {
            ...event.payload,
            task: { ...event.payload.task, packageDisposition: "active" as const },
          },
        })),
        original = makeTaskProjection({ rootDir, eventStore });

      for (const event of events) {
        const plan = taskLifecycleWritePlan(event);
        eventStore.append({ event, plan, blobs: [] });
        original.apply(event, plan);
      }
      original.close();

      // A cache written by the build whose constant was 38 while the cleaner was already in place:
      // the retired key is back in the row and the announced version matches the cleaner's own.
      const legacyCache = new DatabaseSync(original.path);
      try {
        const row = legacyCache.prepare("SELECT snapshot_json FROM task_snapshot WHERE task_id = ?").get(taskId) as
          | { readonly snapshot_json: string }
          | undefined;
        assert.ok(row);
        const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
        snapshot.codeDocWitnesses = [];
        legacyCache
          .prepare("UPDATE task_snapshot SET snapshot_json = ? WHERE task_id = ?")
          .run(JSON.stringify(snapshot), taskId);
        legacyCache
          .prepare("UPDATE projection_meta SET schema_version = ? WHERE singleton = 1")
          .run(releasedSnapshotSchemaVersion);
      } finally {
        legacyCache.close();
      }

      // No replay may be forced. A schema bump here is what the rejected first cut did, and on a real
      // 3.3 GB cache it made attach unservable: 216-340 s of replay with a 107 s no-progress gap
      // against a 30 s ready-watchdog. The read boundary strips the retired key instead, so this
      // listener must stay silent.
      const discard = t.mock.method(console, "error", () => undefined),
        opened = makeTaskProjection({ rootDir, eventStore });
      try {
        opened.catchUp();
        const result = makeTaskQueryReadModel({
          rootDir: canonicalRoot(rootDir),
          projection: opened,
          readPinnedEntities: () => [],
          judgments: {
            closeout: (() => ({ readiness: "missing", blocker: "execution", gates: [] })) as never,
            blocking: (() => []) as never,
          },
        }).guiTasks({ limit: 50 });

        // The regression proper: the row the ledger holds is served, and it is not reported as
        // isolated. Before the read-boundary strip this is `[]` plus one `invalidRows` entry.
        assert.deepEqual(
          result.rows.map(({ taskId: rowTaskId }) => rowTaskId),
          [taskId],
          "a cache carrying the retired snapshot key must serve its rows instead of isolating them",
        );
        assert.deepEqual(result.invalidRows, [], "the retired snapshot key must not isolate the row");
        // Nothing was discarded, so no rebuild was triggered by opening this cache.
        const discarded = discard.mock.calls
          .map((call) => JSON.parse(call.arguments[0] as string) as Record<string, unknown>)
          .filter((entry) => entry.event === "projection_discard_started");
        assert.deepEqual(discarded, [], "opening the cache must not force a replay");
        assert.equal(makeTaskProjection({ rootDir, eventStore }).readCut().watermark, events.length);
      } finally {
        opened.close();
        await eventStore.drain();
      }
    });
  });

  test("an existing schema-37 cache with retired codeDoc fields rebuilds before guiTasks reads it", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo_3(rootDir);
      const taskId = "task-cache-upgrade",
        eventStore = makeTaskEventStore({ repoId: "projection-cache-upgrade", rootDir }),
        events = lifecycleFixture({ taskId }).events.map((event) => ({
          ...event,
          payload: {
            ...event.payload,
            task: { ...event.payload.task, packageDisposition: "active" as const },
          },
        })),
        original = makeTaskProjection({ rootDir, eventStore });

      for (const event of events) {
        const plan = taskLifecycleWritePlan(event);
        eventStore.append({ event, plan, blobs: [] });
        original.apply(event, plan);
      }
      original.close();

      const legacyCache = new DatabaseSync(original.path);
      try {
        const row = legacyCache.prepare("SELECT snapshot_json FROM task_snapshot WHERE task_id = ?").get(taskId) as
          | { readonly snapshot_json: string }
          | undefined;
        assert.ok(row);
        const snapshot = JSON.parse(row.snapshot_json) as {
          readonly task: Record<string, unknown>;
        };
        // Both retired carriers an older cache can hold: the witness projection and the codeDoc key
        // that this delivery narrowed out of the closeout override vocabulary.
        snapshot.task.closeoutOverrides = { codeDoc: true };
        (snapshot as unknown as Record<string, unknown>).codeDocWitnesses = [];
        legacyCache
          .prepare("UPDATE task_snapshot SET snapshot_json = ? WHERE task_id = ?")
          .run(JSON.stringify(snapshot), taskId);
        legacyCache
          .prepare("UPDATE projection_meta SET schema_version = ? WHERE singleton = 1")
          .run(oldSnapshotSchemaVersion);
      } finally {
        legacyCache.close();
      }

      const discard = t.mock.method(console, "error", () => undefined),
        upgraded = makeTaskProjection({ rootDir, eventStore });
      try {
        upgraded.catchUp();
        const result = makeTaskQueryReadModel({
          rootDir: canonicalRoot(rootDir),
          projection: upgraded,
          readPinnedEntities: () => [],
          judgments: {
            closeout: (() => ({ readiness: "missing", blocker: "execution", gates: [] })) as never,
            blocking: (() => []) as never,
          },
        }).guiTasks({ limit: 50 });

        assert.deepEqual(
          result.rows.map(({ taskId: rowTaskId }) => rowTaskId),
          [taskId],
        );
        assert.deepEqual(result.invalidRows, []);
        assert.equal(discard.mock.callCount(), 1);
        const migration = JSON.parse(discard.mock.calls[0]!.arguments[0] as string) as Record<string, unknown>;
        assert.equal(migration.event, "projection_discard_started");
        assert.equal(migration.reason, "schema_mismatch");
        assert.equal(migration.schemaVersion, oldSnapshotSchemaVersion);
        assert.ok(
          Number(migration.supportedSchemaVersion) > oldSnapshotSchemaVersion,
          "the build must support a snapshot version newer than the cache it discards",
        );
        assert.equal(upgraded.readCut().watermark, events.length);
      } finally {
        upgraded.close();
        await eventStore.drain();
      }
    });
  });
});
