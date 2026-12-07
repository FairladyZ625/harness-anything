// harness-test-tier: integration
import { runtimeProcessFixture } from "./fixtures/runtime-process.ts";
import { probeSuccessExecutable } from "./fixtures/runtime-stub.ts";
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { type AgentDefinitionSnapshot } from "@harness-anything/kernel";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";

import { CAUSAL_CONTEXT_MAX_BYTES } from "../src/daemon-host/dispatch-causal-context.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";

import { fleetFixture, git, initRepo, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { evidence } from "./task-surface.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
const replicaQuota = 64 * 1024 * 1024;
const causalContextTimeoutMs = process.platform === "win32" ? 180_000 : 60_000;
test(
  "remote-edge dispatch serves causal context from the newly confirmed replica cut",
  { timeout: causalContextTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t, ["tasks/task-fleet-fleet"], [], "local", "# English\n# 中文\n");
    t.after(() => fixture.close());
    const center = await fixture.center(),
      edgeRoot = path.join(fixture.root, "causal-edge"),
      edgeUserRoot = path.join(fixture.root, "causal-edge-user"),
      viewRoot = path.join(fixture.root, "causal-edge-view"),
      uid = process.getuid?.() ?? 0,
      localAuth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
      } as const;
    fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
    mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
    initRepo(edgeRoot);
    writeFileSync(
      path.join(edgeRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: causal-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    git(edgeRoot, "add", "harness");
    git(edgeRoot, "commit", "-qm", "edge harness");
    // The workspace mirror is materialized BEFORE the causal neighborhood exists at the center,
    // so the decision, fact, and relations recorded below are never in the edge workspace. The
    // replica is caught up after them: if the provider prompt carries them, the block came from
    // the newly confirmed replica cut, not from workspace files.
    const catchUp = () =>
      catchUpReplica({
        readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
        port: center.port,
        ca: fixture.cert,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        diskQuotaBytes: replicaQuota,
      });
    await catchUp();
    applyFleetMirrorCut(viewRoot, fixture.subject.repoId, edgeRoot, "pull");
    // Relation writes are admitted against the canonical vertical's relation
    // direction registry, which reads the materialized declaration document —
    // migrate publishes it through the real write path.
    const vertical = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "vertical-declaration-migrate" },
      localAuthFixture(),
    );
    assert.ok(vertical.outcome === "applied" || vertical.outcome === "no_changes", JSON.stringify(vertical));
    if (vertical.outcome === "applied")
      await waitForFleetPublication(fixture.host, fixture.subject.repoId, vertical.opId, localAuthFixture());
    const parent = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-create", taskId: "task_edge_parent", title: "Edge Work" },
      localAuthFixture(),
    );
    assert.equal(parent.outcome, "applied", JSON.stringify(parent));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, parent.opId, localAuthFixture());
    const parentPackage = String((parent as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(
      fixture.repo,
      parentPackage,
      (planPath) =>
        fixture.host.run(fixture.subject.repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
      "Edge Work",
    );
    const parentPlan = `${parentPackage}/task_plan.md`;
    const parentFile = path.join(fixture.repo, "harness", parentPlan);
    writeFileSync(
      parentFile,
      readFileSync(parentFile, "utf8").replace(
        "## Constraints",
        "## Constraints\n\nEdge must not publish without acceptance.",
      ),
    );
    const savedParent = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "doc-submit", paths: [parentPlan] },
      localAuthFixture(),
    );
    assert.equal(savedParent.outcome, "applied", JSON.stringify(savedParent));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, savedParent.opId, localAuthFixture());
    const moved = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "task-amend",
        taskId: fixture.subject.taskId,
        patches: [{ field: "parentTaskId", value: "task_edge_parent" }],
      },
      localAuthFixture(),
    );
    assert.equal(moved.outcome, "applied", JSON.stringify(moved));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, moved.opId, localAuthFixture());
    const proposed = await fixture.host.run(
        fixture.subject.repoId,
        {
          kind: "decision-propose",
          jsonInput: JSON.stringify({
            title: "CENTERFRESH-ZQ decision",
            question: "Does the edge see post-pull center context?",
            riskTier: "low",
            urgency: "low",
            vertical: "software/coding",
            preset: "standard-task",
            decisionClass: "ordinary",
            appliesTo: { modules: ["daemon"], productLines: [] },
            chosen: [{ id: "CH1", text: "Serve the center cut over fleet reads", rationale: "Edge mirrors lag." }],
            rejected: [{ id: "RJ1", text: "Summarize the mirror", whyNot: "Stale markdown is not canonical." }],
            claims: [{ id: "C1", text: "Mirrors trail the center cut.", loadBearing: true }],
            fulfillments: [],
          }),
          body: "# CENTERFRESH-ZQ decision\n\nServe the center cut.\n",
        },
        localAuthFixture(),
      ),
      decisionId = String(evidence(proposed).decisionId);
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, proposed.opId, localAuthFixture());
    const fact = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "fact-record",
        factId: "F-C1EDFACE",
        statement: "CENTERFRESH-ZQ evidence recorded post-pull.",
        evidenceSource: "packages/daemon/src/daemon-host/fleet-edge-runtime.ts",
        confidence: "high",
        memoryClass: "semantic",
      },
      localAuthFixture(),
    );
    assert.equal(fact.outcome, "applied", JSON.stringify(fact));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, fact.opId, localAuthFixture());
    for (const [sourceRef, targetRef, relationType] of [
      [`decision/${decisionId}/CH1`, `task/${fixture.subject.taskId}`, "derives"],
      [`decision/${decisionId}/C1`, "fact/F-C1EDFACE", "evidenced-by"],
    ] as const) {
      const related = await fixture.host.run(
        fixture.subject.repoId,
        { kind: "relation-relate", sourceRef, targetRef, relationType, rationale: "Fixture edge.", expectedVersion: 0 },
        localAuthFixture(),
      );
      assert.equal(related.outcome, "applied", JSON.stringify(related));
      await waitForFleetPublication(fixture.host, fixture.subject.repoId, related.opId, localAuthFixture());
    }
    const proposedContext = await fixture.host.read(
      fixture.subject.repoId,
      "repo.tasks.runtimeContext.read",
      { taskId: fixture.subject.taskId },
      fixture.auth,
    );
    assert.ok(!proposedContext.causalContext?.includes("# 本任务授权范围"));
    const accepted = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "decision-accept",
        decisionId,
        rationale: "Adopt the current center dispatch contract.",
        judgmentOnlyRationale: "Human approval of the fixture contract.",
        consentBy: "person-owner",
        consentAt: "2026-10-10T00:00:00.000Z",
        consentChannel: "chat",
      },
      localAuthFixture(),
    );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, accepted.opId, localAuthFixture());

    const packagedPeer = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-create", taskId: "task_edge_peer", title: "Concurrent packaged peer" },
      localAuthFixture(),
    );
    assert.equal(packagedPeer.outcome, "applied", JSON.stringify(packagedPeer));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, packagedPeer.opId, localAuthFixture());
    await realizeTaskPlanFixture(
      fixture.repo,
      String((packagedPeer as Record<string, unknown>).packagePath),
      (planPath) =>
        fixture.host.run(fixture.subject.repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
      "Concurrent packaged peer",
    );
    const peerStarted = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-start", taskId: "task_edge_peer", executionId: "execution-edge-peer" },
      localAuthFixture(),
    );
    assert.equal(peerStarted.outcome, "applied", JSON.stringify(peerStarted));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, peerStarted.opId, localAuthFixture());

    registerDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId: fixture.subject.repoId,
      mode: "remote-edge",
      userRoot: edgeUserRoot,
      createConvenienceLinks: false,
    });
    const runtimeDefinition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "causal-edge-codex",
        installationId: "causal-edge-installation",
        kindId: "codex",
        providerId: "openai",
        model: "causal-edge-model",
        reasoningEffort: "high",
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      },
      runtimeInstallation: RuntimeInstallationWitness = {
        installationId: runtimeDefinition.installationId,
        kindId: runtimeDefinition.kindId,
        executablePath: probeSuccessExecutable(fixture.root),
        version: "1.0.0",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      launchedPrompts: string[] = [];
    const edgeHost = await openDaemonHost({
      daemonId: "fleet-causal-edge",
      userRoot: edgeUserRoot,
      runtimeDiscover: () => [runtimeInstallation],
      runtimeLaunch: (prepared, persistence) => {
        launchedPrompts.push(prepared.prompt);
        const runtime = runtimeProcessFixture(t, persistence);
        let output: ((chunk: string) => void) | null = null,
          exit: ((code: number | null) => void) | null = null;
        return {
          ...runtime,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            runtime.onExit(listener);
            exit = runtime.exit;
            queueMicrotask(() => {
              output?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "causal-edge-provider" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "edge done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              exit?.(0);
            });
          },
        };
      },
    });
    fixture.track(() => edgeHost.close());
    await edgeHost.attachmentsSettled();
    await registerFixtureRuntimeInstance(
      edgeHost,
      fixture.subject.repoId,
      localAuth,
      {
        instanceId: runtimeDefinition.instanceId,
        name: "Causal Edge Codex",
        kindId: runtimeDefinition.kindId,
        installationId: runtimeDefinition.installationId,
        providerId: runtimeDefinition.providerId,
        models: [runtimeDefinition.model],
        codex: { reasoningEffort: runtimeDefinition.reasoningEffort },
        authMode: runtimeDefinition.authMode,
      },
      { allowHost: fixture.host },
    );
    await catchUp();
    writeFleetEdgeConfig(edgeUserRoot, fixture.subject.repoId, {
      host: "127.0.0.1",
      port: center.port,
      caPath: fixture.certFile,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      quotaBytes: replicaQuota,
    });
    fixture.owners.signIn(edgeUserRoot, fixture.subject.nodeId, edgeRoot);
    const resident = startResidentReplicaSync({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    fixture.track(resident.close);
    // Line-anchored: the lookup guidance names the tag mid-sentence, so only an
    // element that starts its own line is the injected block.
    const causalBlock = (prompt: string) => /^<task-context[^>]*>[\s\S]*?<\/task-context>/mu.exec(prompt)?.[0] ?? null;
    // Explicit-prompt dispatch: the center block must be prepended to the caller text.
    const explicit = await edgeHost.fleet.edgeRuntime(
      {
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeRoot,
        method: "repo.agentRuntime.spawn",
        action: {
          runtimeInstanceId: runtimeDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Explicit edge mission.",
          taskId: fixture.subject.taskId,
          dispatchKey: "causal-edge-explicit",
        },
      },
      localAuth,
    );
    assert.equal(explicit.outcome, "applied", JSON.stringify(explicit));
    const explicitPrompt = launchedPrompts.at(-1);
    assert.ok(explicitPrompt !== undefined, "the provider launch captured no prompt");
    assert.doesNotMatch(explicitPrompt, /ha (?:graph|work show|task create)/u);
    assert.ok(explicitPrompt.includes(`ha task read-set ${fixture.subject.taskId}`));
    assert.match(explicitPrompt, /task_plan\.md 全文与 <task-context> 已注入上面的 mission，不必再读文件/u);
    assert.doesNotMatch(explicitPrompt, /Read task_plan\.md in that package/u);
    assert.match(explicitPrompt, /# Fleet\n/u, "the mirrored plan body rides the edge mission verbatim");
    assert.match(explicitPrompt, /Exercise the fixture's task lifecycle through canonical repository commands\./u);
    assert.match(explicitPrompt, /# Living Deliverable Protocol/u);
    assert.match(explicitPrompt, /最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u);
    assert.match(explicitPrompt, /资料不足[\s\S]*owner/u);
    assert.ok(explicitPrompt.endsWith("Explicit edge mission."));
    const explicitBlock = causalBlock(explicitPrompt);
    assert.ok(explicitBlock !== null, `no causal block in remote-edge prompt:\n${explicitPrompt}`);
    assert.match(explicitBlock, /CENTERFRESH-ZQ decision/u);
    assert.match(explicitPrompt, /# 本任务授权范围/u);
    assert.match(explicitPrompt, /Edge must not publish without acceptance\./u);
    const parentVersion = /task\/task_edge_parent — [^\n]+revision=(\d+); sha256=([a-f0-9]{64})/u.exec(explicitPrompt);
    assert.ok(parentVersion);
    assert.ok(explicitPrompt.includes(`decision/${decisionId}/CH1; state=in_effect`));
    assert.match(explicitBlock, /CENTERFRESH-ZQ evidence recorded post-pull\./u);
    assert.match(explicitBlock, /<refs>[^<]/u);
    assert.doesNotMatch(explicitBlock, /ha graph/u, "the bare graph command word left the refs tail");
    assert.ok(
      Buffer.byteLength(explicitBlock, "utf8") <= CAUSAL_CONTEXT_MAX_BYTES,
      `causal block is ${Buffer.byteLength(explicitBlock, "utf8")} bytes`,
    );
    // Wait for the first session to settle so the task lease frees, then prove
    // the task-bound (no explicit prompt) remote path carries the same block.
    const outcomeOf = async (runtimeSessionId: unknown) =>
      (
        await fixture.host.read(
          fixture.subject.repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId },
          fixture.auth,
        )
      ).session.activity.outcome;
    await fixture.host.awaitRuntimeSessions(
      fixture.subject.repoId,
      { runtimeSessionIds: [String(explicit.runtimeSessionId)] },
      { ...fixture.auth, connectionSignal: t.signal },
    );
    // dec_614F7BBB18C8687E7EFC72173D: normal exit with final output and no submitted delivery is stopped.
    assert.equal(await outcomeOf(explicit.runtimeSessionId), "stopped", JSON.stringify(fixture.runtimeArchiveReceipts));
    const reclaimed = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "task-start", taskId: fixture.subject.taskId, executionId: fixture.subject.executionId },
      fixture.auth,
    );
    assert.equal(reclaimed.outcome, "applied", JSON.stringify(reclaimed));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, reclaimed.opId, fixture.auth);
    await catchUp();
    const taskBound = await edgeHost.fleet.edgeRuntime(
      {
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot: edgeRoot,
        method: "repo.agentRuntime.spawn",
        action: {
          runtimeInstanceId: runtimeDefinition.instanceId,
          cwd: { scope: "repo-root" },
          taskId: fixture.subject.taskId,
          dispatchKey: "causal-edge-task-bound",
        },
      },
      localAuth,
    );
    assert.equal(taskBound.outcome, "applied", JSON.stringify(taskBound));
    const taskBoundPrompt = launchedPrompts.at(-1) ?? "";
    assert.match(taskBoundPrompt, /最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u);
    assert.doesNotMatch(taskBoundPrompt, /ha (?:graph|work show|task create)/u);
    assert.ok(taskBoundPrompt.includes(`ha task read-set ${fixture.subject.taskId}`));
    assert.match(taskBoundPrompt, /# Fleet\n/u, "the task-bound edge mission inlines the mirrored plan too");
    assert.match(taskBoundPrompt, /资料不足[\s\S]*owner/u);
    const taskBoundBlock = causalBlock(taskBoundPrompt);
    assert.ok(taskBoundBlock !== null, "task-bound remote-edge dispatch lost the causal block");
    assert.match(taskBoundBlock, /CENTERFRESH-ZQ decision/u);
    assert.match(taskBoundPrompt, /# 本任务授权范围/u);
    assert.match(taskBoundPrompt, /Edge must not publish without acceptance\./u);
    assert.ok(taskBoundPrompt.includes(`revision=${parentVersion[1]}; sha256=${parentVersion[2]}`));
    assert.ok(taskBoundPrompt.includes(`decision/${decisionId}/CH1; state=in_effect`));
    // The second dispatch settles against the center too: teardown must not close the center under it.
    await fixture.host.awaitRuntimeSessions(
      fixture.subject.repoId,
      { runtimeSessionIds: [String(taskBound.runtimeSessionId)] },
      { ...fixture.auth, connectionSignal: t.signal },
    );
    assert.notEqual(await outcomeOf(taskBound.runtimeSessionId), null, "the center published the terminal outcome");
    const superseded = await fixture.host.run(
      fixture.subject.repoId,
      {
        kind: "decision-transition",
        decisionId,
        targetState: "superseded",
      },
      localAuthFixture(),
    );
    assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
    const nextContext = await fixture.host.read(
      fixture.subject.repoId,
      "repo.tasks.runtimeContext.read",
      { taskId: fixture.subject.taskId },
      fixture.auth,
    );
    assert.ok(
      !nextContext.causalContext?.includes("# 本任务授权范围"),
      "supersede removes the grant from the next center serving cut",
    );
  },
);
// Dispatch refreshes missing files from the accepted cut before context admission.
// Directory collisions remain in place and fail context admission with domain errors.
for (const probe of [
  { name: "task absent", code: "task_read_failed", message: /Task context is unavailable/u },
  { name: "package absent", code: "runtime_task_package_unavailable", message: /exactly one/u },
  { name: "plan missing", code: "runtime_instance_not_found", message: /unavailable-instance/u },
  {
    name: "plan unreadable",
    code: "runtime_task_package_unavailable",
    message: /has no readable mirrored task plan/u,
  },
  { name: "mission absent", code: "runtime_mission_unavailable", message: /no current mirrored mission/u },
  { name: "mission missing", code: "runtime_instance_not_found", message: /unavailable-instance/u },
  { name: "mission unreadable", code: "runtime_mission_unavailable", message: /mission probe is unreadable/u },
  { name: "mission empty", code: "runtime_mission_unavailable", message: /is empty/u },
  {
    name: "contract unreadable",
    code: "runtime_task_package_unavailable",
    message: /readable mirrored task contract/u,
  },
  { name: "contract unresolved", code: "runtime_task_package_unavailable", message: /scaffold is not resolvable/u },
]) {
  const verb = probe.name.endsWith("missing") ? "refreshes" : "rejects";
  test(`edge task context ${verb} ${probe.name}`, { timeout: causalContextTimeoutMs }, async (t) => {
    const fixture = await fleetFixture(t, ["tasks/task-fleet-fleet"], [], "local", "# English\n# 中文\n");
    t.after(() => fixture.close());
    const missionLogical = "tasks/task-fleet-fleet/artifacts/missions/probe.md";
    mkdirSync(path.join(fixture.repo, "harness/tasks/task-fleet-fleet/artifacts/missions"), { recursive: true });
    writeFileSync(path.join(fixture.repo, "harness", missionLogical), "Run the probe.\n");
    const published = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "doc-submit", paths: [missionLogical] },
      localAuthFixture(),
    );
    assert.equal(published.outcome, "applied", JSON.stringify(published));
    await waitForFleetPublication(fixture.host, fixture.subject.repoId, published.opId, localAuthFixture());
    const center = await fixture.center(),
      workspaceRoot = path.join(fixture.root, "counterexample-edge"),
      viewRoot = path.join(fixture.root, "counterexample-view");
    mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(workspaceRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: counterexample-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    await catchUpReplica({
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    const resident = startResidentReplicaSync({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    fixture.track(resident.close);
    applyFleetMirrorCut(viewRoot, fixture.subject.repoId, workspaceRoot, "pull");
    const packageRoot = path.join(workspaceRoot, "harness/tasks/task-fleet-fleet"),
      missionPath = path.join(packageRoot, "artifacts/missions/probe.md"),
      contractPath = path.join(packageRoot, "task-contract.json");
    assert.match(readFileSync(path.join(packageRoot, "task_plan.md"), "utf8"), /Fleet/u);
    assert.equal(readFileSync(missionPath, "utf8"), "Run the probe.\n");
    if (probe.name === "package absent") writeFileSync(path.join(packageRoot, "INDEX.md"), "task_id: another-task\n");
    if (probe.name === "plan missing" || probe.name === "plan unreadable") {
      rmSync(path.join(packageRoot, "task_plan.md"));
      if (probe.name === "plan unreadable") mkdirSync(path.join(packageRoot, "task_plan.md"));
    }
    if (probe.name === "mission missing" || probe.name === "mission unreadable") {
      rmSync(missionPath);
      if (probe.name === "mission unreadable") mkdirSync(missionPath);
    }
    if (probe.name === "mission empty") writeFileSync(missionPath, " \n");
    if (probe.name === "contract unreadable") writeFileSync(contractPath, "{");
    if (probe.name === "contract unresolved") writeFileSync(contractPath, JSON.stringify({ documents: [] }));
    // An absent mission is requested under a different name, preserving the
    // current manifest and every readable local file before that guard.
    const runtime = openFleetEdgeRuntime({
      readBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      controlBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot,
        method: "repo.agentRuntime.spawn",
        action: {},
      }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "counterexample-user"),
        daemonId: "counterexample-edge",
        endpoint: path.join(fixture.root, "counterexample.sock"),
      },
      ports: {
        runtimeInstances: () => [],
        prepareDaemonGitEnvironment: async () => null,
        prepareRuntimeLaunch: async () => {
          throw new Error("rejected mirror must never launch");
        },
      },
    });
    fixture.track(() => runtime.close());
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        taskId: probe.name === "task absent" ? "task-other" : fixture.subject.taskId,
        missionName: probe.name === "mission absent" ? "missing" : "probe",
        runtimeInstanceId: "unavailable-instance",
        cwd: { scope: "repo-root" },
        dispatchKey: "mirror-probe",
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, probe.code, (error as Error).stack);
        assert.match((error as Error).message, probe.message);
        if (probe.name === "plan missing")
          assert.match(readFileSync(path.join(packageRoot, "task_plan.md"), "utf8"), /Fleet/u);
        if (probe.name === "mission missing") assert.equal(readFileSync(missionPath, "utf8"), "Run the probe.\n");
        return true;
      },
    );
  });
}
test(
  "the center delivers the task's worktree binding and refuses a second node's dispatch while the lease is held",
  { timeout: causalContextTimeoutMs },
  async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const { repoId, taskId } = fixture.subject;
    // dec_57370FF2021DADF04E3B21724D CH1: one read carries what the launching node needs from the center.
    const context = await fixture.host.read(repoId, "repo.tasks.runtimeContext.read", { taskId }, fixture.auth);
    assert.deepEqual(
      {
        schema: context.schema,
        taskId: context.taskId,
        riskTier: context.riskTier,
        riskTierFlowVersion: context.riskTierFlowVersion,
        worktree: context.worktree,
        continuationContext: context.continuationContext,
      },
      {
        schema: "task-runtime-context-read/v3",
        taskId,
        riskTier: "medium",
        riskTierFlowVersion: 1,
        worktree: { branch: taskId, path: `.worktrees/${taskId}` },
        continuationContext: null,
      },
    );
    // The edge assembles the same worker mission from this read, so the reviewer note must cross it.
    assert.match(context.reviewerNote, /closeout-reviewer/u);
    await assert.rejects(
      fixture.host.read(repoId, "repo.tasks.causalContext.read" as never, { taskId }, fixture.auth),
      "the superseded read name is gone, not aliased",
    );
    // CH5: the fixture's node started the task and holds its lease; another node for the same
    // task, with its own execution, dispatches late.
    const late = {
        ...fixture.subject,
        nodeId: "node-two",
        viewId: "node-two_task-fleet",
        executionId: "execution-late",
      },
      dispatchKey = "late-node-dispatch",
      hash = createHash("sha256").update(`${repoId}\0${dispatchKey}`).digest("hex"),
      // The verdict's code, whichever way the ingress hands it back.
      dispatch = (assignment: typeof fixture.subject, role: string | null) =>
        fixture.host
          .runtimeIngress(
            repoId,
            {
              kind: "event",
              type: "runtime_dispatch_requested",
              opId: `runtime-spawn-${hash.slice(0, 32)}`,
              payload: {
                dispatchKey,
                dispatchId: `dispatch_${hash.slice(0, 24)}`,
                runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
                // Match the admission envelope so this probe reaches the submitted-execution check.
                role,
                taskId: assignment.taskId,
                executionId: assignment.executionId,
              },
              dispatchContext: { role, taskId: assignment.taskId, executionId: assignment.executionId },
            },
            fixture.owners.auth(assignment),
          )
          .then(
            (receipt) => String(receipt.code ?? receipt.outcome),
            (error: unknown) => String((error as { readonly code?: unknown }).code),
          );
    assert.equal(await dispatch(late, null), "runtime_task_lease_required");
    // The lease binds both person and node; submitted reviewer admission is a separate path.
    assert.notEqual(await dispatch(fixture.subject, null), "runtime_task_lease_required");
    assert.equal(await dispatch(late, "reviewer"), "task_not_submitted");
  },
);
