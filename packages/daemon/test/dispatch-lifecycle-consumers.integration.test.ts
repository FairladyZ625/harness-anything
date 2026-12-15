// harness-test-tier: integration
// 打开仓库(attach)是保留策略的唯一执行点:这里从真实 openRepoCell 走一遍,证明默认 60 天
// 设置在 attach 时删掉超期归档流、保留未超期的归档与仍在运行的 live 流。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type AgentDefinitionSnapshot,
  type AgentRuntimeEventV1,
  canonicalEventWritePlan,
  decisionReadSurfaces,
  runtimeDefinitionSnapshotArtifact,
  type RuntimeInstallationWitness,
} from "@harness-anything/kernel";
import { activateEmptyCanonicalGeneration, makeTaskEventReader, makeTaskEventStore } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { openDecisionAnnotationStore } from "../src/daemon-host/decision-annotations.ts";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  openDispatchStream,
  readDispatchStream,
} from "../src/daemon-host/dispatch-stream.ts";
import { executionDelegationPath, readExecutionDelegations } from "../src/daemon-host/execution-delegation-store.ts";
import { runFleetRuntimeEventClient } from "../src/daemon-host/fleet/peer.ts";
import {
  canonicalRoot,
  type TaskDispatchRow,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition as definition_2 } from "./fixtures/runtime-ingress.ts";
import {
  type FixtureDispatchPersistence,
  recordStoppedFixtureContainment,
  syntheticStoppedPid,
} from "./fixtures/runtime-process.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { fleetFixture, rawPeer } from "./fleet-runtime-recovery.fixtures.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { grantTestPolicyGroups, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { serveKeycloak } from "./keycloak.fixtures.ts";
import { initRepo as initRepo_2 } from "./migration-import.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { definition as definition_1 } from "./schedule-actions.fixtures.ts";
import { actor, initRepo as initRepo_1 } from "./task-surface.fixtures.ts";

// --- Original host: dispatch-lifecycle-consumers.integration.test.ts ---
describe("dispatch-lifecycle-consumers", () => {
  const definition = definition_1;
  test(
    "Fleet lifecycle admission reads the center without an edge replica and rejects malformed queries",
    { timeout: 60_000 },
    async (t) => {
      const f = await fleetFixture(t, ["tasks/task-fleet-fleet", "agents"]);
      const center = await f.center();
      const peer = await rawPeer(f.track, center.port, f.cert, f.subject.nodeId, "machine-secret");
      const read = (payload: Record<string, unknown>) =>
        peer.request({
          schema: "fleet.operational.read/v1",
          messageId: "lifecycle-read",
          repoId: f.subject.repoId,
          method: "repo.agentRuntime.lifecycle.read",
          payload,
        });
      const result = await read({ by: "active", limit: 100 });
      assert.equal(result.schema, "fleet.operational.read.result/v1");
      if (result.schema === "fleet.operational.read.result/v1") {
        assert.equal(result.result.status, "ready");
        assert.deepEqual(result.result.rows, []);
      }
      for (const query of [
        { by: "active", limit: 101 },
        { by: "session" },
        { by: "dispatch", dispatchIds: [] },
        { by: "unknown", limit: 1 },
        { by: "constructor", limit: 1 },
        { by: "__proto__", limit: 1 },
        { by: "active", limit: 1, unexpected: true },
      ]) {
        const refused = await read(query);
        assert.equal(refused.schema, "fleet.error/v1");
        if (refused.schema === "fleet.error/v1") assert.equal(refused.code, "invalid_field");
      }
    },
  );

  for (const capacity of [1, 2])
    test(
      `center lifecycle admission enforces instance capacity ${capacity} and reuses released slots`,
      { timeout: 60_000 },
      async (t) => {
        const f = await fleetFixture(t, undefined, undefined, undefined, undefined, undefined, false, {
          [definition.instanceId]: capacity,
        });
        const center = await f.center();
        const peer = {
          port: center.port,
          ca: f.cert,
          nodeId: f.subject.nodeId,
          credential: "machine-secret",
          repoId: f.subject.repoId,
          readAccessToken: async () => `device-token-${f.subject.nodeId}`,
        };
        const dispatch = (key: string) => {
          const hash = createHash("sha256").update(`${f.subject.repoId}\0${key}`).digest("hex");
          return {
            opId: `capacity-${key}`,
            eventType: "runtime_dispatch_requested",
            dispatchContext: { role: null, taskId: null, executionId: null },
            payload: {
              dispatchId: `dispatch_${hash.slice(0, 24)}`,
              runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
              instanceId: definition.instanceId,
              installationId: definition.installationId,
              kindId: definition.kindId,
              dispatchKey: key,
              definitionSnapshotRef: "artifact:runtime-definition/capacity-test",
              definitionSnapshot: definition,
            },
          };
        };
        const first = dispatch("first");
        await runFleetRuntimeEventClient({ ...peer, ...first });
        await runFleetRuntimeEventClient({
          ...peer,
          opId: "first-started",
          eventType: "runtime_session_started",
          payload: {
            runtimeSessionId: first.payload.runtimeSessionId,
            instanceId: definition.instanceId,
            installationId: definition.installationId,
            kindId: definition.kindId,
            definitionSnapshotRef: first.payload.definitionSnapshotRef,
            launchGeneration: 1,
            attachable: true,
          },
        });
        if (capacity > 1) await runFleetRuntimeEventClient({ ...peer, ...dispatch("second") });
        const before = f.eventCount();
        await assert.rejects(runFleetRuntimeEventClient({ ...peer, ...dispatch("full") }), {
          code: "runtime_capacity_exhausted",
        });
        assert.equal(f.eventCount(), before, "full capacity must not append an independent group");
        await runFleetRuntimeEventClient({
          ...peer,
          opId: "first-cancel",
          eventType: "runtime_session_cancelled",
          payload: { runtimeSessionId: first.payload.runtimeSessionId },
        });
        await assert.rejects(runFleetRuntimeEventClient({ ...peer, ...dispatch("cancel-only") }), {
          code: "runtime_capacity_exhausted",
        });
        await runFleetRuntimeEventClient({
          ...peer,
          opId: "first-stopped",
          eventType: "runtime_session_exited",
          payload: { runtimeSessionId: first.payload.runtimeSessionId },
        });
        const race = await Promise.allSettled(
          ["race-a", "race-b"].map((key) => runFleetRuntimeEventClient({ ...peer, ...dispatch(key) })),
        );
        assert.equal(
          race.filter((r) => r.status === "fulfilled").length,
          1,
          "accepted stop frees one slot; concurrent independent groups cannot both reserve it",
        );
        const rejected = race.find((r) => r.status === "rejected");
        assert.ok(rejected?.status === "rejected");
        assert.equal(rejected.reason.code, "runtime_capacity_exhausted", "a reservation counts before process start");
      },
    );
});
// --- Consolidated from dispatch-advisory-edge.integration.test.ts ---
describe("dispatch-advisory-edge", () => {
  // Real center projection + local-only annotations + authenticated edge JSON-RPC read.
  test(
    "edge GUI and CLI dispatch reads return center advisory values and absence without a local annotation store",
    { timeout: 120_000 },
    async (t) => {
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
      const created = await f.command("center-node", {
        kind: "task-create",
        taskId: "advice-task",
        title: "Advisory read",
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const started = await f.command("center-node", { kind: "task-start", taskId: "advice-task" });
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const hash = createHash("sha256").update("lease-repo\0advisory-edge").digest("hex"),
        dispatchId = `dispatch_${hash.slice(0, 24)}`;
      const dispatched = await f.host.runtimeIngress(
        "lease-repo",
        {
          kind: "event",
          type: "runtime_dispatch_requested",
          opId: `runtime-spawn-${hash.slice(0, 32)}`,
          payload: {
            dispatchId,
            runtimeSessionId: `runtime_${hash.slice(24, 48)}`,
            instanceId: "fixture-runtime",
            installationId: "fixture-installation",
            kindId: "codex",
            dispatchKey: "advisory-edge",
            definitionSnapshotRef: "artifact:runtime-definition/advisory-edge",
            definitionSnapshot: {
              schema: "agent-definition-snapshot/v1",
              configVersion: 1,
              instanceId: "fixture-runtime",
              installationId: "fixture-installation",
              kindId: "codex",
              providerId: "openai",
              model: "fixture-model",
              reasoningEffort: null,
              endpointKind: "official",
              baseUrlHash: null,
              authMode: "subscription",
            },
            taskId: "advice-task",
            executionId: started.receipt!.executionId,
          },
        },
        localAuthFixture(),
      );
      assert.equal(dispatched.outcome, "applied", JSON.stringify(dispatched));
      const e = await fleetEdgeHostFixture(t, f);
      // This direct server fixture performs hello only; opt in as the current CLI client does.
      await e.rpc.handle({ jsonrpc: "2.0", id: "lifecycle", method: "protocol.dispatchLifecycle.enable", params: {} });
      const read = async (payload: Record<string, unknown> = { taskId: "advice-task" }) => {
        const response = await e.rpc.handle({
          jsonrpc: "2.0",
          id: "advisory",
          method: "repo.task.dispatches",
          params: { repo: { repoId: "lease-repo" }, payload },
        });
        assert.ok(response && "result" in response, JSON.stringify(response));
        return response.result as { dispatches: readonly TaskDispatchRow[] };
      };
      const empty = await read();
      assert.equal(empty.dispatches[0]!.dispatchId, dispatchId);
      assert.equal(empty.dispatches[0]!.advisories, undefined);
      const store = openDecisionAnnotationStore(f.repo),
        advisory = {
          pointId: "dispatch-stop-reason",
          questionVersion: "pilot2-choice-v2",
          selected: "environment_unavailable",
          distribution: { environment_unavailable: 0.9, insufficient_information: 0.1 },
          options: [
            { id: "environment_unavailable", text: "Environment unavailable" },
            { id: "insufficient_information", text: "Insufficient information" },
          ],
          provider: {
            providerId: "test-provider",
            vendor: "openrouter" as const,
            requestedModel: "model-a",
            resolvedModel: "model-b",
            modelVersion: null,
            providerRoute: null,
          },
          usage: { inputTokens: 12, outputTokens: 3, reportedCost: null },
          latencyMs: 24,
        };
      for (const surface of decisionReadSurfaces) {
        await store.reserve({
          key: `edge-advisory-${surface}`,
          pointId: advisory.pointId,
          questionVersion: advisory.questionVersion,
          bindingDigest: "b".repeat(64),
          event: "dispatch.settled",
          show: [surface],
          dispatchId,
          subjectRef: `dispatch/${dispatchId}`,
          now: "2026-10-19T00:00:00.000Z",
          egress: {
            subjectRef: `dispatch/${dispatchId}`,
            dispatchId,
            pointId: advisory.pointId,
            fields: ["report.body"],
            providerId: "test-provider",
            model: "model-a",
            sentAt: "2026-10-19T00:00:00.000Z",
            inputDigest: "c".repeat(64),
          },
        });
        await store.succeed(`edge-advisory-${surface}`, { ...advisory, pointId: surface }, "2026-10-19T00:00:01.000Z");
      }
      for (const advisorySurface of [undefined, ...decisionReadSurfaces]) {
        const payload = { taskId: "advice-task", ...(advisorySurface ? { advisorySurface } : {}) };
        const center = await f.host.read("lease-repo", "repo.task.dispatches", payload, localAuthFixture());
        assert.deepEqual(center.dispatches[0]!.advisories, [
          { ...advisory, pointId: advisorySurface ?? "task.dispatches", evaluatedAt: "2026-10-19T00:00:01.000Z" },
        ]);
        assert.deepEqual((await read(payload)).dispatches, center.dispatches);
        assert.deepEqual(
          (await read({ taskIds: ["advice-task"], limit: 500, ...(advisorySurface ? { advisorySurface } : {}) }))
            .dispatches,
          center.dispatches,
        );
      }
      // Valid stored prose may exceed a frame; the transport still returns the
      // center's full advisory through the edge JSON-RPC path.
      await store.succeed(
        "edge-advisory-gui.dispatch",
        {
          ...advisory,
          options: advisory.options.map((option) => ({ ...option, text: "长评审依据".repeat(30_000) })),
        },
        "2026-10-19T00:00:02.000Z",
      );
      const oversized = await e.rpc.handle({
        jsonrpc: "2.0",
        id: "oversized",
        method: "repo.task.dispatches",
        params: {
          repo: { repoId: "lease-repo" },
          payload: { taskIds: ["advice-task"], limit: 500, advisorySurface: "gui.dispatch" },
        },
      });
      assert.ok(oversized && "result" in oversized, JSON.stringify(oversized));
      const full = oversized.result as { readonly dispatches: readonly { readonly advisories?: readonly unknown[] }[] };
      assert.equal(JSON.stringify(full).length > 98_304, true);
      assert.equal(
        (full.dispatches[0]?.advisories?.[0] as typeof advisory | undefined)?.options[0]?.text,
        "长评审依据".repeat(30_000),
      );
      const unpaged = await e.rpc.handle({
        jsonrpc: "2.0",
        id: "oversized-single",
        method: "repo.task.dispatches",
        params: { repo: { repoId: "lease-repo" }, payload: { taskId: "advice-task", advisorySurface: "gui.dispatch" } },
      });
      assert.ok(unpaged && "result" in unpaged);
      const unpagedFull = unpaged.result as typeof full;
      assert.equal(
        (unpagedFull.dispatches[0]?.advisories?.[0] as typeof advisory | undefined)?.options[0]?.text,
        "长评审依据".repeat(30_000),
      );
      // The center owns the canonical row but not this node's dispatch stream. Join the stream
      // back in on the edge read, and keep the center read free of evidence it cannot observe.
      const runtimeSessionId = `runtime_${hash.slice(24, 48)}`,
        transcriptRef = `file:.harness/runtime/dispatches/${dispatchId}.jsonl`,
        ingress = (type: string, payload: Record<string, unknown>) =>
          f.host.runtimeIngress(
            "lease-repo",
            { kind: "event", type, opId: `runtime-${type}-${hash.slice(0, 16)}`, payload },
            localAuthFixture(),
          );
      assert.equal(
        (
          await ingress("runtime_session_started", {
            runtimeSessionId,
            instanceId: "fixture-runtime",
            installationId: "fixture-installation",
            kindId: "codex",
            definitionSnapshotRef: "artifact:runtime-definition/advisory-edge",
            launchGeneration: 1,
            attachable: true,
          })
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await ingress("runtime_session_provider_bound", {
            runtimeSessionId,
            providerSessionId: "provider-session-edge",
            transcriptRef,
          })
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await ingress("runtime_session_task_bound", {
            runtimeSessionId,
            taskId: "advice-task",
            executionId: started.receipt!.executionId,
            providerSessionId: "provider-session-edge",
            transcriptRef,
          })
        ).outcome,
        "applied",
      );
      openDispatchStream(e.edgeRoot, {
        dispatchId,
        taskId: "advice-task",
        executionId: started.receipt!.executionId,
        runtimeSessionId,
        instanceId: "fixture-runtime",
        kindId: "codex",
        startedAt: new Date().toISOString(),
      });
      appendRuntimeWorkerRecord(e.edgeRoot, dispatchId, {
        kind: "process_started",
        occurredAt: new Date().toISOString(),
        pid: process.pid,
      });
      appendRuntimeWorkerRecord(e.edgeRoot, dispatchId, {
        kind: "provider_event",
        occurredAt: new Date().toISOString(),
        event: { type: "item.started", item: { type: "command_execution" } },
      });
      const centerRow = (
          await f.host.read("lease-repo", "repo.task.dispatches", { taskId: "advice-task" }, localAuthFixture())
        ).dispatches[0]!,
        edgeRow = (await read()).dispatches[0]!;
      // The accepted provider binding names the transcript at both nodes. Only the edge has the
      // local tool activity; that display evidence must not change the central lifecycle policy.
      assert.equal(centerRow.activityStatus, "thinking");
      assert.equal(centerRow.eventStreamRef, transcriptRef);
      assert.equal(edgeRow.eventStreamRef, transcriptRef);
      assert.equal(edgeRow.activityStatus, "tool");
      assert.deepEqual(edgeRow.lifecycle, centerRow.lifecycle);

      await store.remove(dispatchId);
      assert.equal((await read()).dispatches[0]!.advisories, undefined);
      assert.equal(existsSync(path.join(e.edgeRoot, ".harness/decision-annotations.json")), false);
    },
  );
});
// --- Consolidated from dispatch-archive-retention.integration.test.ts ---
describe("dispatch-archive-retention", () => {
  const binding = withPolicyGroup({ actor, source: "local" as const }, "contributor");

  function initRepo(root: string): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      [
        "schema: harness-anything/v1",
        "name: dispatch-retention-test",
        "layout:",
        "  authoredRoot: harness",
        "  localRoot: .harness",
        "settings:",
        "  defaultVertical: software/coding",
        "  defaultPreset: standard-task",
        "  defaultProfile: baseline",
        "",
      ].join("\n"),
    );
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "--quiet");
    git("config", "user.name", "Retention Test");
    git("config", "user.email", "retention@example.invalid");
    git("add", "harness/harness.yaml");
    git("commit", "--quiet", "-m", "fixture");
  }

  function archivedStreamFixture(rootDir: string, dispatchId: string, ageDays: number): string {
    const at = new Date(Date.now() - ageDays * 86_400_000);
    openDispatchStream(rootDir, {
      dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId: `runtime-${dispatchId}`,
      instanceId: "instance-retention",
      startedAt: at.toISOString(),
    });
    const live = dispatchStreamPath(rootDir, dispatchId),
      archive = path.join(path.dirname(live), "archive"),
      archived = path.join(archive, `${dispatchId}.jsonl`);
    mkdirSync(archive, { recursive: true });
    renameSync(live, archived);
    // No mtime backdating: attach must age the stream from the header inside it.
    return archived;
  }

  test("opening a repository prunes archived dispatch streams past the default 60-day retention", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-retention-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(root);
      const rootDir = canonicalRoot(root),
        expired = archivedStreamFixture(rootDir, "dispatch_0123456789abcdef01234567", 61),
        retained = archivedStreamFixture(rootDir, "dispatch_23456789abcdef0123456789", 30),
        liveId = "dispatch_456789abcdef0123456789ab";
      openDispatchStream(rootDir, {
        dispatchId: liveId,
        taskId: null,
        executionId: null,
        runtimeSessionId: "runtime-still-live",
        instanceId: "instance-retention",
        startedAt: new Date().toISOString(),
      });
      const liveFile = dispatchStreamPath(rootDir, liveId);

      cell = await openRepoCell({
        repoId: workspaceId("dispatch-retention"),
        rootDir,
        ownerId: "dispatch-retention-test",
      });

      // The prune rides the attach write queue behind git-backed publication work; the deletion of
      // the expired stream is the arrival, not the queue counter that drops before it runs.
      await waitForArrival(() => (existsSync(expired) ? null : true), watchFileArrival(expired));
      assert.equal(existsSync(expired), false, "the 61-day-old archived stream is pruned at attach");
      assert.equal(existsSync(retained), true, "the 30-day-old archived stream is inside retention");
      assert.equal(existsSync(liveFile), true, "a still-live stream is never touched");
    } finally {
      await cell?.close();
      removeTempRepository(root);
    }
  });

  test("a Fact archived before attach still protects the expired stream its evidence names", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-retention-archived-fact-")),
      factId = "F-0000ARCH",
      protectedId = "dispatch_1300000000000000000000ff";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(root);
      const rootDir = canonicalRoot(root),
        repoId = workspaceId("dispatch-retention-archived-fact");
      cell = await openRepoCell({ repoId, rootDir, ownerId: "dispatch-retention-archived-fact" });
      const fact = await cell.run(
          {
            kind: "fact-record",
            factId,
            statement: "This run's transcript is the evidence for the finding.",
            evidenceSource: `.harness/runtime/dispatches/archive/${protectedId}.jsonl`,
            confidence: "high",
            memoryClass: "episodic",
          },
          binding,
        ),
        archived = await cell.run({ kind: "fact-archive", factId, reason: "closeout bookkeeping" }, binding);
      assert.equal(fact.outcome, "applied", JSON.stringify(fact));
      assert.equal(archived.outcome, "applied", JSON.stringify(archived));
      await waitForFixturePublication(cell, archived.opId, binding);
      assert.equal(
        existsSync(path.join(rootDir, "harness", "facts", `${factId}.md`)),
        false,
        "archive retires the managed document; only the canonical row keeps the evidence source",
      );

      // Both streams appear after the Fact is already archived, so the attach prune below is the
      // first retention pass that can see this evidence — the exact case where a disk scan of
      // facts/*.md would have deleted the named stream.
      const protectedStream = archivedStreamFixture(rootDir, protectedId, 120),
        expired = archivedStreamFixture(rootDir, "dispatch_2400000000000000000000ff", 61);

      await cell.close();
      cell = await openRepoCell({ repoId, rootDir, ownerId: "dispatch-retention-archived-fact" });
      // The unprotected stream being gone is the proof the prune ran in this attach.
      for (let round = 0; round < 150 && existsSync(expired); round += 1)
        await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(existsSync(expired), false, "the prune ran at this attach");
      assert.equal(existsSync(protectedStream), true, "an archived Fact's evidence still holds its stream back");
    } finally {
      await cell?.close();
      removeTempRepository(root);
    }
  });
});
// --- Consolidated from dispatch-parent-session.integration.test.ts ---
describe("dispatch-parent-session", () => {
  const bindingSessionId = "runtime_89abcdef0123456789abcdef",
    personBinding = withPolicyGroup(
      {
        actor: { principal: { personId: "person-parent-session" }, executor: null },
        source: "local" as const,
      },
      "admin",
    ),
    executorBinding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-parent-session" },
          executor: { kind: "agent" as const, id: `runtime-session:${bindingSessionId}` },
        },
        source: "local" as const,
      },
      "admin",
    ),
    installation: RuntimeInstallationWitness = {
      installationId: "installation-parent-session",
      kindId: "codex",
      executablePath: "/opt/witnessed/parent-session",
      version: "1.0.0",
      observedAt: "2026-08-28T00:00:00.000Z",
    };

  test(
    "a local binding executor names the parent runtime session when the caller passes none",
    { timeout: 300_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-parent-session-binding-")),
        root = path.join(parent, "repo");
      mkdirSync(root);
      grantTestPolicyGroups(["person-parent-session"], "admin");
      git(root, "init", "-q");
      git(root, "config", "user.name", "Parent Session Test");
      git(root, "config", "user.email", "parent-session@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const cell = await openRepoCell({
        repoId: workspaceId("parent-session-binding"),
        rootDir: canonicalRoot(root),
        ownerId: "parent-session-test",
        runtimeInstances: () => [{ ...runtimeInstance("codex-parent"), permissionMode: "workspace-write" }],
        prepareRuntimeLaunch: async (instanceId, request) => ({
          definition: definition(instanceId, request.model ?? "codex-parent-model"),
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_prepared, persistence) => fakeProcess(syntheticStoppedPid(0), "success", persistence),
      });
      try {
        await installSquad(cell);
        const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: "codex-parent",
            agentId: "parent-leader",
            targetAgentId: "parent-worker",
            squadId: "parent-squad",
            cwd: { scope: "repo-root" },
            prompt: "Delegate one worker without an explicit parent field.",
            taskId: null,
            dispatchKey: "parent-session-binding",
          },
          executorBinding,
        );
        const stream = readDispatchStream(root, String(receipt.dispatchId));
        assert.ok(stream, "delegated dispatch stream exists");
        assert.equal(stream.header.parentRuntimeSessionId, bindingSessionId);
      } finally {
        await cell.close();
        removeTempRepository(parent);
      }
    },
  );

  test(
    "a leader-only squad decision keeps attribution and settles success or failure from its process exit",
    { timeout: 300_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-parent-session-archive-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        taskId = "task_parent_session_archive",
        executionId = "execution-parent-session-archive";
      const eventually = <T>(read: () => T | null | Promise<T | null>, ..._rest: unknown[]): Promise<T> =>
        waitForArrival(read, watchDirectoryArrival(parent));
      let launches = 0;
      mkdirSync(root);
      grantTestPolicyGroups(["person-parent-session"], "admin");
      git(root, "init", "-q");
      git(root, "config", "user.name", "Parent Session Test");
      git(root, "config", "user.email", "parent-session@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const cell = await openRepoCell({
        repoId: workspaceId("parent-session-archive"),
        rootDir: canonicalRoot(root),
        ownerId: "parent-session-test",
        runtimeDaemonRoute: {
          userRoot,
          daemonId: "parent-session-archive",
          endpoint: path.join(userRoot, "parent-session-archive.sock"),
        },
        runtimeInstances: () => [{ ...runtimeInstance("codex-parent"), permissionMode: "workspace-write" }],
        prepareRuntimeLaunch: async (instanceId, request) => ({
          definition: definition(instanceId, request.model ?? "codex-parent-model"),
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_prepared, persistence) => {
          const attempt = launches;
          launches += 1;
          return fakeProcess(
            syntheticStoppedPid(1 + attempt),
            attempt === 0 ? "converged" : "failed-converged",
            persistence,
          );
        },
      });
      try {
        await installSquad(cell);
        await startTask(cell, root, taskId, executionId);
        const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: "codex-parent",
            agentId: "parent-leader",
            squadId: "parent-squad",
            cwd: { scope: "repo-root" },
            prompt: "Run as the attributed squad leader.",
            taskId,
            dispatchKey: "parent-session-archive",
          },
          personBinding,
        );
        const stream = readDispatchStream(root, String(receipt.dispatchId));
        assert.ok(stream, "leader dispatch stream exists");
        assert.equal(stream.header.squadId, "parent-squad");
        assert.equal(Object.hasOwn(stream.header, "parentRuntimeSessionId"), false);
        assert.equal(Object.hasOwn(stream.header, "delegatedByAgentId"), false);
        const rows = await eventually(async () => {
          const result = (await cell.read("repo.task.dispatches", { taskId })) as {
            readonly dispatches: readonly {
              readonly squadId?: string;
              readonly parentRuntimeSessionId?: string;
              readonly endedAt: string | null;
              readonly outcome: string | null;
              readonly status: string;
              readonly dispatchPath?: string | null;
            }[];
          };
          const settled = result.dispatches.find((row) => row.endedAt !== null);
          return settled?.dispatchPath ? result.dispatches : null;
        });
        const leaderRow = rows.find((row) => row.squadId === "parent-squad");
        assert.ok(leaderRow, "settled leader row keeps its squad attribution");
        assert.equal(Object.hasOwn(leaderRow, "parentRuntimeSessionId"), false);
        assert.equal(leaderRow.squadId, "parent-squad");
        assert.equal(leaderRow.outcome, "succeeded");
        assert.equal(leaderRow.status, "succeeded");
        const document = (await cell.read("repo.tasks.document.read", {
            taskId,
            path: `artifacts/dispatches/${String(receipt.dispatchId)}.json`,
          })) as { readonly body: string },
          archived = JSON.parse(document.body) as Record<string, unknown>;
        assert.equal(archived.squadId, "parent-squad");
        // The leader's structured squad decision witnesses the turn, so the settled archive and the
        // dispatch row agree on success instead of the row restating an archived unknown.
        assert.equal(archived.outcome, "succeeded");
        assert.equal(Object.hasOwn(archived, "parentRuntimeSessionId"), false);
        assert.equal(Object.hasOwn(archived, "delegatedByAgentId"), false);
        await assertLeaseReleasedBeforeOutcome(root, taskId, executionId, String(receipt.runtimeSessionId));

        const failedTaskId = "task_parent_session_archive_failed",
          failedExecutionId = "execution-parent-session-archive-failed";
        await startTask(cell, root, failedTaskId, failedExecutionId);
        const failedReceipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: "codex-parent",
            agentId: "parent-leader",
            squadId: "parent-squad",
            cwd: { scope: "repo-root" },
            prompt: "Exit non-zero after declaring convergence.",
            taskId: failedTaskId,
            dispatchKey: "parent-session-archive-failed",
          },
          personBinding,
        );
        const failedRows = await eventually(async () => {
            const result = (await cell.read("repo.task.dispatches", { taskId: failedTaskId })) as {
              readonly dispatches: readonly {
                readonly runtimeSessionId: string;
                readonly endedAt: string | null;
                readonly outcome: string | null;
                readonly status: string;
              }[];
            };
            return result.dispatches.some((row) => row.endedAt !== null) ? result.dispatches : null;
          }),
          failedRow = failedRows.find((row) => row.runtimeSessionId === failedReceipt.runtimeSessionId);
        assert.ok(failedRow, "failed leader dispatch settles");
        assert.equal(failedRow.outcome, "failed");
        assert.equal(failedRow.status, "failed");
        await assertLeaseReleasedBeforeOutcome(
          root,
          failedTaskId,
          failedExecutionId,
          String(failedReceipt.runtimeSessionId),
        );
      } finally {
        await cell.close();
        removeTempRepository(parent);
      }
    },
  );

  async function assertLeaseReleasedBeforeOutcome(
    rootDir: string,
    taskId: string,
    executionId: string,
    runtimeSessionId: string,
  ): Promise<void> {
    let releaseIndex = -1,
      outcomeIndex = -1;
    while (outcomeIndex < 0) {
      const store = makeTaskEventReader({ repoId: "parent-session-archive", rootDir });
      try {
        const events = store.read().events;
        releaseIndex = events.findIndex(
          (event) =>
            event.type === "lease_released" &&
            event.taskId === taskId &&
            event.payload.execution.executionId === executionId,
        );
        outcomeIndex = events.findIndex(
          (event) =>
            event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
        );
      } finally {
        await store.drain();
      }
      if (outcomeIndex < 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(releaseIndex >= 0, `execution lease ${executionId} was released`);
    assert.ok(outcomeIndex >= 0, `runtime session ${runtimeSessionId} has a terminal outcome`);
    assert.ok(releaseIndex < outcomeIndex, "lease release precedes the terminal runtime outcome");
  }

  async function installSquad(cell: Awaited<ReturnType<typeof openRepoCell>>): Promise<void> {
    for (const declaration of [
      {
        schema: "agent-declaration/v1",
        id: "parent-leader",
        name: "Parent Leader",
        instructions: "Delegate work.",
        runtimes: [{ type: "codex" }],
      },
      {
        schema: "agent-declaration/v1",
        id: "parent-worker",
        name: "Parent Worker",
        instructions: "Do the work.",
        runtimes: [{ type: "codex" }],
      },
      {
        schema: "squad-declaration/v1",
        id: "parent-squad",
        name: "Parent Squad",
        leader: "parent-leader",
        workers: ["parent-worker"],
        leaderTurnBudget: 4,
        roster: "# Parent Squad",
      },
    ])
      assert.equal(
        (
          await cell.run(
            { kind: declaration.schema.startsWith("agent-") ? "agent-install" : "squad-install", declaration },
            personBinding,
          )
        ).outcome,
        "applied",
      );
  }

  async function startTask(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    rootDir: string,
    taskId: string,
    executionId: string,
  ): Promise<void> {
    const created = await cell.run({ kind: "task-create", taskId, title: taskId }, personBinding);
    assert.equal(created.outcome, "applied");
    await waitForFixturePublication(cell, created.opId, personBinding);
    await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, personBinding),
    );
    assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, personBinding)).outcome, "applied");
  }

  function runtimeInstance(instanceId: string): RuntimeInstanceSummary {
    return {
      schemaVersion: 2,
      instanceId,
      name: instanceId,
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "openai",
      models: [`${instanceId}-model`],
      defaultModel: `${instanceId}-model`,
      enabled: true,
      permissionMode: "read-only",
      codex: {
        reasoningEffort: null,
        baseUrl: null,
        baseUrlConfigured: false,
        wire_api: null,
        requires_openai_auth: null,
        http_headers: null,
      },
      authMode: "subscription",
      authState: "configured",
      authReadiness: { status: "ready", code: null, hint: null },
      isolationState: "enforced",
    };
  }

  function definition(instanceId: string, model: string): AgentDefinitionSnapshot {
    return {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId,
      installationId: installation.installationId,
      kindId: "codex",
      providerId: "openai",
      model,
      reasoningEffort: null,
      endpointKind: "official",
      baseUrlHash: null,
      authMode: "subscription",
    };
  }

  function fakeProcess(
    pid: number,
    behavior: "success" | "converged" | "failed-converged" | "429",
    persistence: FixtureDispatchPersistence,
  ): RuntimeProcess {
    let output: ((chunk: string) => void) | null = null,
      exit: ((code: number | null) => void) | null = null,
      terminated = false;
    recordStoppedFixtureContainment(persistence, pid);
    return {
      pid,
      onOutput: (listener) => {
        output = listener;
      },
      onErrorOutput: () => undefined,
      onExit: (listener) => {
        exit = listener;
        setImmediate(() => {
          if (terminated) return;
          const frames = [
            { type: "thread.started", thread_id: `provider-${pid}` },
            ...(behavior === "success"
              ? [{ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } }]
              : []),
            {
              type: "item.completed",
              item: {
                id: "message",
                type: "agent_message",
                text: behavior.includes("converged")
                  ? JSON.stringify({
                      schema: "squad-decision/v1",
                      action: "converged",
                      report: "# Parent session synthesis\n\nWorker result verified.\n",
                    })
                  : "done",
              },
            },
            { type: "turn.completed" },
          ];
          output?.(`${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`);
          exit?.(behavior === "429" || behavior === "failed-converged" ? 1 : 0);
        });
      },
      terminate: () => {
        terminated = true;
      },
    };
  }

  function git(root: string, ...args: string[]): void {
    execFileSync("git", ["-C", root, ...args]);
  }
});
// --- Consolidated from dispatch-stream-sync-freeze.repro.integration.test.ts ---
describe("dispatch-stream-sync-freeze", () => {
  const initRepo = initRepo_1;
  const here = path.resolve(import.meta.dirname, "..");
  test("repro: synchronous dispatch scans defer timers and hold queued repo-cell reads", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-dispatch-sync-freeze-")),
      rootDir = path.join(parent, "repo"),
      repoId = workspaceId("dispatch-sync-freeze");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      mkdirSync(rootDir);
      initRepo(rootDir);
      const primitive = measurePrimitiveCurve(parent);
      for (const sample of primitive) {
        assert.equal(sample.rows, sample.expectedRows, JSON.stringify(sample));
        assert.equal(sample.timerFiredDuringScan, false, JSON.stringify(sample));
        assert.ok(sample.elapsedMs >= 0, JSON.stringify(sample));
        assert.ok(sample.timerDelayMs >= sample.elapsedMs, JSON.stringify(sample));
      }
      context.diagnostic(`primitive=${JSON.stringify(primitive)}`);

      writeStreams(rootDir, 4_000, { payloadBytes: 128 * 1024 });
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "dispatch-sync-freeze" });
      const startedAt = performance.now();
      const list = cell.read("repo.agentRuntime.tokenUsage", {});
      const reads = Array.from({ length: 20 }, () =>
        cell.read("repo.settings.read").then(() => Math.round(performance.now() - startedAt)),
      );
      await list;
      const completionMs = await Promise.all(reads),
        rangeMs = Math.max(...completionMs) - Math.min(...completionMs),
        maxMs = Math.max(...completionMs);
      assert.ok(maxMs > 0, JSON.stringify({ completionMs, maxMs, rangeMs }));
      context.diagnostic(
        `cell=${JSON.stringify({ completionMs, maxMs, rangeMs, queueDepth: cell.status().queueDepth })}`,
      );
    } finally {
      await cell?.close();
      removeTempRepository(parent);
    }
  });

  function measurePrimitiveCurve(parent: string): readonly ProbeSample[] {
    const samples: ProbeSample[] = [];
    for (const count of [100, 1_000, 4_000] as const) {
      const rootDir = path.join(parent, `primitive-${count}`);
      mkdirSync(rootDir);
      writeStreams(rootDir, count, { payloadBytes: 0 });
      samples.push(
        measureInProbe(rootDir, "headers", count, false),
        measureInProbe(rootDir, "summaries", count, false),
      );
      removeTempRepository(rootDir);
    }
    const rootDir = path.join(parent, "primitive-4000-large");
    mkdirSync(rootDir);
    writeStreams(rootDir, 4_000, { payloadBytes: 128 * 1024 });
    samples.push(measureInProbe(rootDir, "headers", 4_000, false), measureInProbe(rootDir, "summaries", 4_000, false));
    archiveStreams(rootDir, 200);
    samples.push(measureInProbe(rootDir, "headers", 3_800, true), measureInProbe(rootDir, "summaries", 4_000, true));
    removeTempRepository(rootDir);
    return samples;
  }

  function writeStreams(rootDir: string, count: number, input: { readonly payloadBytes: number }): void {
    const live = path.join(rootDir, ".harness", "runtime", "dispatches"),
      payload = "x".repeat(input.payloadBytes),
      startedAt = "2026-09-30T03:17:27.784Z";
    mkdirSync(live, { recursive: true });
    for (let index = 0; index < count; index += 1) {
      const suffix = index.toString(16).padStart(24, "0"),
        dispatchId = `dispatch_${suffix}`,
        header = {
          schema: "runtime-dispatch-stream/v1",
          kind: "dispatch",
          dispatchId,
          taskId: null,
          executionId: null,
          runtimeSessionId: `runtime_${suffix}`,
          instanceId: "repro",
          startedAt,
          eventStreamRef: `file:.harness/runtime/dispatches/${dispatchId}.jsonl`,
        },
        body = `${JSON.stringify(header)}\n${JSON.stringify({ schema: header.schema, kind: "provider_event", occurredAt: startedAt, event: payload })}\n`;
      writeFileSync(path.join(live, `${dispatchId}.jsonl`), body);
    }
  }

  function archiveStreams(rootDir: string, count: number): void {
    const live = path.join(rootDir, ".harness", "runtime", "dispatches"),
      archive = path.join(live, "archive");
    mkdirSync(archive);
    for (let index = 0; index < count; index += 1) {
      const suffix = index.toString(16).padStart(24, "0"),
        name = `dispatch_${suffix}.jsonl`;
      renameSync(path.join(live, name), path.join(archive, name));
    }
  }

  function measureInProbe(
    rootDir: string,
    operation: "headers" | "summaries",
    expectedRows: number,
    archive: boolean,
  ): ProbeSample {
    const script = `
    import { readAllDispatchStreamSummaries, readDispatchStreamHeaders } from ${JSON.stringify(pathToFileURL(path.join(here, "src/daemon-host/dispatch-stream.ts")).href)};
    const rootDir = ${JSON.stringify(rootDir)};
    let scanFinished = false;
    let timerFiredDuringScan = false;
    const startedAt = performance.now();
    let timerDelayMs = -1;
    setTimeout(() => { timerFiredDuringScan = !scanFinished; timerDelayMs = performance.now() - startedAt; }, 0);
    const rows = ${operation === "headers" ? "readDispatchStreamHeaders(rootDir)" : "readAllDispatchStreamSummaries(rootDir)"};
    const elapsedMs = performance.now() - startedAt;
    scanFinished = true;
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.stdout.write(JSON.stringify({ operation: ${JSON.stringify(operation)}, expectedRows: ${String(expectedRows)}, archive: ${String(archive)}, rows: rows.length, elapsedMs, timerDelayMs, timerFiredDuringScan }));
  `;
    const output = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      },
    );
    return JSON.parse(output) as ProbeSample;
  }

  type ProbeSample = {
    readonly operation: "headers" | "summaries";
    readonly expectedRows: number;
    readonly archive: boolean;
    readonly rows: number;
    readonly elapsedMs: number;
    readonly timerDelayMs: number;
    readonly timerFiredDuringScan: boolean;
  };
});
// --- Consolidated from auto-poll-eligibility.integration.test.ts ---
describe("auto-poll-eligibility", () => {
  const definition = definition_2;
  test("PG center polls reuse both reads across a committed heartbeat and refresh on exit", async (t) => {
    const pg = await pgRuntimeFixture();
    t.after(async () => {
      await pg.pool.end();
      await pg.close();
    });
    // Only this isolated cluster's new connections. Count statement headers, never log values.
    await pg.adminPool.query("ALTER DATABASE postgres SET log_parameter_max_length = 0");
    await pg.adminPool.query("ALTER DATABASE postgres SET log_statement = 'all'");
    const repoId = workspaceId("poll-eligibility"),
      root = path.join(pg.root, "repository"),
      nodePrincipal = { nodeId: "edge-a", personId: "person-1" },
      auth = { transportKind: "fleet-tls" as const, nodePrincipal },
      binding = withPolicyGroup(
        {
          actor: { principal: { personId: nodePrincipal.personId }, executor: null },
          source: { kind: "node" as const, nodeId: nodePrincipal.nodeId },
        },
        "maintainer",
      );
    mkdirSync(root);
    const cell = await openBootstrappedRepoCell({
      rootDir: canonicalRoot(root),
      repoId,
      ownerId: "poll-center",
      mode: "remote-center",
      storage: {
        backend: "postgres",
        connectionString: pg.connectionString,
        authorityConnectionString: pg.managementConnectionString,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-1"], policyEpoch: 1 },
        materialize: false,
      },
    });
    try {
      const api = createDaemonHostRepositoryApi({
        cells: new Map([[repoId, cell]]),
        binding: async () => binding,
        hostCodedError,
        now: () => new Date().toISOString(),
      } as unknown as DaemonHostApiContext);
      const dispatchKey = "poll-runtime",
        { runtimeSessionId, dispatchId } = runtimeDispatchIdentity(repoId, dispatchKey),
        artifact = runtimeDefinitionSnapshotArtifact(definition),
        session = {
          runtimeSessionId,
          instanceId: definition.instanceId,
          installationId: definition.installationId,
          kindId: definition.kindId,
          definitionSnapshotRef: artifact.ref,
        };
      const append = async (action: Parameters<typeof cell.runtimeIngress>[0]) => {
        const before = cell.status().ledgerRevision!;
        const receipt = await cell.runtimeIngress(action, binding);
        assert.equal(receipt.outcome, "applied", String(receipt.code));
        assert.equal(cell.status().ledgerRevision, before + 1);
        assert.equal(cell.status().projectionWatermark, before + 1);
      };
      await append({
        kind: "event",
        type: "runtime_dispatch_requested",
        opId: "poll-dispatch",
        dispatchContext: { role: null, taskId: null, executionId: null },
        payload: { ...session, dispatchId, dispatchKey, definitionSnapshot: definition },
        resultBody: artifact.body,
      });
      await append({
        kind: "event",
        type: "runtime_session_started",
        opId: "poll-start",
        payload: { ...session, launchGeneration: 1, attachable: true },
      });
      // Asynchronous writer work also reads the head. Attribute polls by their
      // task-page and assignment queries, and report total traffic separately.
      const statements = () =>
        readFileSync(path.join(pg.root, "postgres.log"), "utf8")
          .split(/LOG:\s+(?:statement|execute [^:]+):/gu)
          .slice(1);
      const poll = async (phase: string) => {
        const start = statements().length;
        assert.deepEqual((await api.readNodeAutoDispatchCandidates(repoId, auth)).candidates, []);
        const middle = statements().length;
        assert.deepEqual((await api.readNodeAutoClaimCandidates(repoId, auth)).candidates, []);
        const all = statements();
        const groups = [all.slice(start, middle), all.slice(middle)];
        const sessions = groups.map((group) => group.filter((sql) => /^\s*BEGIN[^\n]*READ ONLY/iu.test(sql)).length);
        const counts = groups.map((group) => group.filter((sql) => /\bFROM\s+ha_projection_meta\b/iu.test(sql)).length);
        const reads = [
          groups[0].filter((sql) => /\bha_task_snapshots\b/u.test(sql)).length,
          groups[1].filter((sql) => /\bha_relations\b/u.test(sql)).length,
        ];
        t.diagnostic(
          `${phase} PG statements [dispatch, claim] = ${JSON.stringify(groups.map((g) => g.length))}, read sessions = ${JSON.stringify(sessions)}, projection cuts = ${JSON.stringify(counts)}, candidate queries = ${JSON.stringify(reads)}`,
        );
        return reads;
      };
      assert.ok((await poll("cold")).every((n) => n > 0));
      assert.deepEqual(await poll("warm"), [0, 0]);
      await append({
        kind: "event",
        type: "runtime_session_liveness_changed",
        opId: "poll-heartbeat",
        payload: { runtimeSessionId, liveness: "stale" },
      });
      const heartbeat = await poll("heartbeat");
      await append({
        kind: "event",
        type: "runtime_session_exited",
        opId: "poll-exit",
        payload: { runtimeSessionId, dispatchId },
      });
      assert.ok((await poll("exit")).every((n) => n > 0));
      assert.deepEqual(heartbeat, [0, 0]);
    } finally {
      await cell.close();
    }
  });
});
// --- Consolidated from delegated-executor-ledger-ops.integration.test.ts ---
describe("delegated-executor-ledger-ops", () => {
  const initRepo = initRepo_2;
  const runtimeSessionId = "runtime-ledger-ops",
    taskId = "task-delegated-batch-target",
    issuerPersonId = "person_zeyu",
    delegatedExecutor = { kind: "agent", id: `runtime-session:${runtimeSessionId}` } as const,
    principalBinding = withPolicyGroup(
      { actor: { principal: { personId: issuerPersonId }, executor: null }, source: "local" as const },
      "admin",
    ),
    delegatedAction = () => ({
      kind: "task-amend",
      taskId,
      patches: [{ field: "title", value: "Delegated ledger operations" }],
      executor: delegatedExecutor,
    });

  test("a delegated RuntimeSession runs lifecycle Actions on a task it is not bound to", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-delegated-executor-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      await seedRuntimeSession(rootDir);
      let now = "2026-09-19T10:00:00.000Z";
      cell = await openRepoCell({
        repoId: workspaceId("delegated-ledger-ops"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "delegated-executor",
        now: () => now,
        runtimeDaemonRoute: {
          userRoot: path.join(rootDir, ".daemon-user"),
          daemonId: "delegated-executor",
          endpoint: path.join(rootDir, ".daemon-user", "daemon.sock"),
        },
      });
      assert.equal(
        (await cell.run({ kind: "task-create", taskId, title: "Batch closeout target" }, principalBinding)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "people-delegate",
              tokenId: "det_ledger_ops_1",
              runtimeSessionId,
              action: ["task-amend"],
              expiresAt: "2026-09-19T12:00:00.000Z",
            },
            principalBinding,
          )
        ).outcome,
        "applied",
      );

      const delegated = await cell.run(
        delegatedAction(),
        withPolicyGroup(
          {
            actor: { principal: { personId: issuerPersonId }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
      const decision = delegated.authorizationDecision as unknown as {
        readonly actor?: unknown;
        readonly bindingsUsed?: readonly Readonly<Record<string, unknown>>[];
      };
      assert.deepEqual(decision?.actor, {
        principal: { personId: issuerPersonId },
        executor: delegatedExecutor,
      });
      assert.deepEqual(
        decision?.bindingsUsed?.find((binding) => binding.proof === "delegated-execution-token"),
        {
          proof: "delegated-execution-token",
          tokenId: "det_ledger_ops_1",
          issuerPersonId,
          runtimeSessionId,
        },
      );
      const amended = makeTaskEventReader({ repoId: "delegated-ledger-ops", rootDir })
        .read()
        .events.find((event) => event.type === "task_amended" && event.taskId === taskId);
      assert.deepEqual(amended?.actor, {
        principal: { personId: issuerPersonId },
        executor: delegatedExecutor,
      });

      now = "2026-09-19T10:30:00.000Z";
      assert.equal(
        (await cell.run({ kind: "people-revoke-delegation", tokenId: "det_ledger_ops_1" }, principalBinding)).outcome,
        "applied",
      );
      const revokedClaim = await cell.run(
        delegatedAction(),
        withPolicyGroup(
          {
            actor: { principal: { personId: issuerPersonId }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(revokedClaim.outcome, "op_rejected", JSON.stringify(revokedClaim));
      assert.equal(revokedClaim.code, "executor_binding_invalid");
      assert.match(
        String(revokedClaim.diagnostic?.expectation),
        /det_ledger_ops_1.*revoked at 2026-09-19T10:30:00\.000Z/u,
      );

      const otherSession = await cell.run(
        { ...delegatedAction(), executor: { kind: "agent", id: "runtime-session:unrelated-runtime" } },
        withPolicyGroup(
          { actor: { principal: { personId: issuerPersonId }, executor: null }, source: "local" },
          "admin",
        ),
      );
      assert.equal(otherSession.code, "executor_binding_invalid");
      assert.match(String(otherSession.rejectionExplanation), /not canonically bound/u);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  async function seedRuntimeSession(rootDir: string): Promise<void> {
    const store = makeTaskEventStore({
        repoId: "delegated-ledger-ops",
        rootDir,
        activationPreflight: activateEmptyCanonicalGeneration,
      }),
      occurredAt = "2026-09-19T09:00:00.000Z",
      common = (revision: number) => ({
        schema: "agent-runtime-event/v1" as const,
        eventId: `event-delegated-${revision}`,
        workspaceRevision: revision,
        opId: `op-delegated-${revision}`,
        actor: { principal: { personId: issuerPersonId }, executor: null },
        source: "local" as const,
        occurredAt,
      }),
      events = [
        {
          ...common(1),
          type: "runtime_installation_observed",
          payload: {
            installationId: "installation-codex",
            kindId: "codex",
            protocolFamily: "codex",
            hostRef: "host:local",
            version: "1.0.0",
            discoverySource: "wrapper",
            capabilities: ["structured_witness", "resume", "attach", "session_identity"],
          },
        },
        {
          ...common(2),
          type: "runtime_dispatch_requested",
          payload: {
            dispatchId: "dispatch_delegated0000000000000001",
            runtimeSessionId,
            instanceId: "delegated-instance",
            installationId: "installation-codex",
            kindId: "codex",
            dispatchKey: "delegated-ledger-ops-once",
            definitionSnapshotRef: "artifact:runtime-definition/delegated",
            definitionSnapshot: {
              schema: "agent-definition-snapshot/v1",
              configVersion: 1,
              instanceId: "delegated-instance",
              installationId: "installation-codex",
              kindId: "codex",
              providerId: "openai",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              endpointKind: "official",
              baseUrlHash: null,
              authMode: "subscription",
            },
          },
        },
        {
          ...common(3),
          type: "runtime_session_started",
          payload: {
            runtimeSessionId,
            instanceId: "delegated-instance",
            installationId: "installation-codex",
            kindId: "codex",
            definitionSnapshotRef: "artifact:runtime-definition/delegated",
            launchGeneration: 1,
            attachable: true,
          },
        },
      ] as readonly AgentRuntimeEventV1[];
    for (const event of events)
      store.append({ event, plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId), blobs: [] });
    await store.drain();
  }
});
// --- Consolidated from execution-delegation-private.integration.test.ts ---
describe("execution-delegation-private", () => {
  const runtimeSessionId = "runtime-ledger-ops",
    issuerPersonId = "person_zeyu";

  test("center private delegation survives restart and narrows online Keycloak permission", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-s6-private-")),
      rootDir = path.join(root, "repo"),
      userRoot = path.join(root, "user"),
      realm = await serveKeycloak();
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    t.after(async () => {
      await cell?.close();
      await realm.close();
      removeTempRepository(root);
    });
    mkdirSync(rootDir);
    execFileSync("git", ["init", "--quiet", rootDir]);
    execFileSync("git", [
      "-C",
      rootDir,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "fixture",
    ]);
    await seedRuntimeSession(rootDir);
    const accessToken = realm.keycloak.account(issuerPersonId),
      route = { userRoot, daemonId: "s6-private", endpoint: path.join(root, "daemon.sock") },
      binding = {
        actor: { principal: { personId: issuerPersonId }, executor: null },
        source: "local" as const,
        identityAuthorization: {
          session: {
            personId: issuerPersonId,
            accessToken,
            url: realm.url,
            realm: "harness",
            clientId: "harness-center",
          },
        },
      },
      actions = ["task-create", "task-amend", "people-delegate", "people-revoke-delegation"];
    realm.keycloak.permit(issuerPersonId, "delegated-ledger-ops", actions);
    realm.keycloak.permit(issuerPersonId, "delegated-ledger-ops:task/task-private-target", actions);
    realm.keycloak.permit(issuerPersonId, "delegated-ledger-ops:person/" + issuerPersonId, actions);
    let now = "2026-09-19T10:00:00.000Z",
      holdAudit = false;
    const open = () =>
      openRepoCell({
        repoId: workspaceId("delegated-ledger-ops"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "s6-private",
        runtimeDaemonRoute: route,
        now: () => now,
        killpoint: (point) => {
          if (holdAudit && point === "before_event_write") throw new Error("fixture holds the audit");
        },
      });
    cell = await open();
    const amend = {
        kind: "task-amend",
        taskId: "task-private-target",
        patches: [{ field: "title", value: "Private delegation" }],
        executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
      },
      issue = {
        kind: "people-delegate",
        tokenId: "det_private",
        runtimeSessionId,
        action: ["task-amend"],
        expiresAt: "2026-09-19T12:00:00.000Z",
        idempotencyKey: "private-once",
      };
    assert.equal(
      (await cell.run({ kind: "task-create", taskId: "task-private-target", title: "Target" }, binding)).outcome,
      "applied",
    );
    assert.equal((await cell.run(amend, binding)).code, "executor_binding_invalid");
    holdAudit = true;
    const unsettled = await cell.run(issue, binding);
    assert.equal(unsettled.outcome, "indeterminate", JSON.stringify(unsettled));
    holdAudit = false;
    assert.equal((await cell.run(amend, binding)).code, "executor_binding_invalid");
    const issued = await cell.run(issue, binding);
    assert.equal(issued.outcome, "applied", JSON.stringify(issued));
    assert.equal((await cell.run(issue, binding)).outcome, "applied");
    assert.equal((await cell.run({ ...issue, action: ["task-create"] }, binding)).code, "revision_conflict");
    const file = executionDelegationPath(route, "delegated-ledger-ops");
    assert.equal(readExecutionDelegations(file, "delegated-ledger-ops").records.length, 1);
    const [firstIssue, competingIssue] = await Promise.all([
      cell.run(
        { ...issue, tokenId: "det_concurrent", action: ["task-create"], idempotencyKey: "concurrent-one" },
        binding,
      ),
      cell.run(
        { ...issue, tokenId: "det_concurrent", action: ["task-create"], idempotencyKey: "concurrent-two" },
        binding,
      ),
    ]);
    assert.equal(firstIssue.outcome, "applied");
    assert.equal(competingIssue.code, "invalid_delegated_execution_token");
    assert.equal(readExecutionDelegations(file, "delegated-ledger-ops").records.length, 2);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(path.join(rootDir, "harness", "people.yaml")), false);
    await cell.close();
    cell = await open();
    await cell.settlePendingMaterialization("private delegation restart");
    const materialization = cell.status().materialization;
    assert.equal(materialization?.state, "ok", JSON.stringify(materialization));
    const delegated = await cell.run(amend, binding);
    assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
    assert.ok(
      delegated.authorizationDecision.bindingsUsed.some((proof) => proof.proof === "delegated-execution-token"),
    );
    const forbidden = await cell.run({ ...amend, kind: "task-delete" }, binding);
    assert.equal(forbidden.code, "executor_binding_invalid");
    const otherSource = { ...binding, source: { kind: "node" as const, nodeId: "other" } };
    assert.equal((await cell.run(amend, otherSource)).code, "executor_binding_invalid");
    assert.throws(() => readExecutionDelegations(file, "other-repo"));
    const otherToken = realm.keycloak.account("person_other");
    realm.keycloak.permit("person_other", "delegated-ledger-ops", actions);
    const otherPrincipal = {
      ...binding,
      actor: { principal: { personId: "person_other" }, executor: null },
      identityAuthorization: {
        session: { ...binding.identityAuthorization.session, personId: "person_other", accessToken: otherToken },
      },
    };
    assert.equal((await cell.run(amend, otherPrincipal)).code, "executor_binding_invalid");
    writeFileSync(path.join(rootDir, "harness", "people.yaml"), '{"roles":[{"roleId":"owner"}]}');
    const deniedBinding = {
      ...binding,
      authorizationDecision: delegated.authorizationDecision,
      identityAuthorization: { session: { ...binding.identityAuthorization.session, accessToken: "unknown" } },
    };
    const denied = await cell.run(amend, deniedBinding);
    assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
    const offlineBinding = {
      ...binding,
      identityAuthorization: { session: { ...binding.identityAuthorization.session, url: "http://127.0.0.1:1" } },
    };
    const beforeOffline = makeTaskEventReader({ repoId: "delegated-ledger-ops", rootDir }).read().revision;
    assert.equal(typeof beforeOffline, "number");
    const offline = await cell.run(amend, offlineBinding);
    assert.equal(offline.outcome, "op_rejected", JSON.stringify(offline));
    assert.equal(offline.code, "keycloak_unavailable");
    assert.equal(makeTaskEventReader({ repoId: "delegated-ledger-ops", rootDir }).read().revision, beforeOffline);
    now = "2026-09-19T12:00:00.000Z";
    assert.equal((await cell.run(amend, binding)).code, "executor_binding_invalid");
    now = "2026-09-19T10:30:00.000Z";
    const [revoked, queuedAfterRevoke] = await Promise.all([
      cell.run({ kind: "people-revoke-delegation", tokenId: "det_private" }, binding),
      cell.run(amend, binding),
    ]);
    assert.equal(revoked.outcome, "applied");
    assert.equal(queuedAfterRevoke.code, "executor_binding_invalid");
    await cell.close();
    cell = await open();
    assert.equal((await cell.run(amend, binding)).code, "executor_binding_invalid");
  });

  async function seedRuntimeSession(rootDir: string): Promise<void> {
    const store = makeTaskEventStore({
        repoId: "delegated-ledger-ops",
        rootDir,
        activationPreflight: activateEmptyCanonicalGeneration,
      }),
      occurredAt = "2026-09-19T09:00:00.000Z",
      common = (revision: number) => ({
        schema: "agent-runtime-event/v1" as const,
        eventId: `event-delegated-${revision}`,
        workspaceRevision: revision,
        opId: `op-delegated-${revision}`,
        actor: { principal: { personId: issuerPersonId }, executor: null },
        source: "local" as const,
        occurredAt,
      }),
      events = [
        {
          ...common(1),
          type: "runtime_installation_observed",
          payload: {
            installationId: "installation-codex",
            kindId: "codex",
            protocolFamily: "codex",
            hostRef: "host:local",
            version: "1.0.0",
            discoverySource: "wrapper",
            capabilities: ["structured_witness", "resume", "attach", "session_identity"],
          },
        },
        {
          ...common(2),
          type: "runtime_dispatch_requested",
          payload: {
            dispatchId: "dispatch_delegated0000000000000001",
            runtimeSessionId,
            instanceId: "delegated-instance",
            installationId: "installation-codex",
            kindId: "codex",
            dispatchKey: "delegated-ledger-ops-once",
            definitionSnapshotRef: "artifact:runtime-definition/delegated",
            definitionSnapshot: {
              schema: "agent-definition-snapshot/v1",
              configVersion: 1,
              instanceId: "delegated-instance",
              installationId: "installation-codex",
              kindId: "codex",
              providerId: "openai",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              endpointKind: "official",
              baseUrlHash: null,
              authMode: "subscription",
            },
          },
        },
        {
          ...common(3),
          type: "runtime_session_started",
          payload: {
            runtimeSessionId,
            instanceId: "delegated-instance",
            installationId: "installation-codex",
            kindId: "codex",
            definitionSnapshotRef: "artifact:runtime-definition/delegated",
            launchGeneration: 1,
            attachable: true,
          },
        },
      ] as readonly AgentRuntimeEventV1[];
    for (const event of events)
      store.append({ event, plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId), blobs: [] });
    await store.drain();
  }
});
