// harness-test-tier: integration
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskEventReader } from "@harness-anything/storage";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import { waitForDurableValue, waitForArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { purgeRepoCache } from "../src/daemon-host/repo-cache-purge.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { grantTestPolicyGroups, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  appendIncidentActionReceipt,
  readIncidentActionReceipt,
} from "../src/daemon-host/decision-incident-receipt.ts";
import { openDispatchStream, readDispatchStreamHeaders } from "../src/daemon-host/dispatch-stream.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import { actor } from "./task-surface.fixtures.ts";
import { definition, installation, initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";

test(
  "an abnormal dispatch keeps its evidence readable after the dispatches cache is purged",
  { timeout: process.platform === "win32" ? 90_000 : 30_000 },
  async (context) => {
    const settlementErrors: string[] = [];
    context.mock.method(console, "error", (...args: unknown[]) => {
      settlementErrors.push(args.map(String).join(" "));
    });
    const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-evidence-")),
      providerHome = path.join(root, "provider-home"),
      providerSessionId = "provider-evidence";
    mkdirSync(providerHome, { recursive: true });
    initIngressRepo(root, process.getuid?.() ?? 0);
    let output: ((chunk: string, persisted?: boolean) => void) | undefined,
      exit: ((code: number | null) => void) | undefined;
    const cell = await openRepoCell({
      repoId: workspaceId("dispatch-evidence"),
      rootDir: canonicalRoot(root),
      ownerId: "dispatch-evidence-test",
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: "dispatch-evidence-test",
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex Evidence",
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
      prepareRuntimeLaunch: async (_instanceId, request) => ({
        definition,
        installation,
        executablePath: installation.executablePath,
        args: ["exec", "--json", "-"],
        env: { ...process.env, CODEX_HOME: providerHome },
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: (_prepared, persistence) => ({
        ...fixtureRuntimeProcess(context, persistence),
        onOutput: (listener) => {
          output = listener;
        },
        onErrorOutput: () => undefined,
        onExit: (listener) => {
          exit = listener;
        },
      }),
    });
    let cellClosed = false;
    try {
      const binding = withPolicyGroup(
          { actor: { principal: { personId: "person-evidence" }, executor: null }, source: "local" as const },
          "admin",
        ),
        taskId = "task-dispatch-evidence",
        created = await cell.run(
          { kind: "task-create", taskId, title: "Dispatch evidence", presetId: "docs-task" },
          binding,
        );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(
        root,
        packagePath,
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Dispatch evidence",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId }, binding)).outcome, "applied");
      const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Preserve the transport before it is compacted",
            taskId,
            dispatchKey: "forensics",
          },
          binding,
        ),
        dispatchId = String(receipt.dispatchId);
      assert.ok(output, "the runtime output listener must be attached");
      assert.ok(exit, "the runtime exit listener must be attached");
      output(
        [
          JSON.stringify({ type: "thread.started", thread_id: providerSessionId, request_id: "request-1" }),
          JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "authorization: Bearer sk-provider-secret" },
          }),
          JSON.stringify({ type: "turn.failed", error: { message: "provider disconnected" } }),
        ]
          .map((record) => `${record}\n`)
          .join(""),
      );
      await waitForArrival(
        () => (readDispatchStreamSummary(root, dispatchId)?.providerSessionId === providerSessionId ? true : null),
        watchFileArrival(dispatchStreamPath(root, dispatchId)),
      );
      const rollout = path.join(
        providerHome,
        "sessions",
        "2026",
        "11",
        "05",
        `rollout-2026-11-05T00-00-00-${providerSessionId}.jsonl`,
      );
      mkdirSync(path.dirname(rollout), { recursive: true });
      writeFileSync(
        rollout,
        `${JSON.stringify({
          type: "session_meta",
          payload: { id: providerSessionId, token: "sk-provider-secret", turn_id: "turn-1" },
        })}\n`,
      );
      exit(1);
      const terminal = await waitForArrival(
        () => readDispatchStreamSummary(root, dispatchId)?.terminalOutcome ?? null,
        watchFileArrival(dispatchStreamPath(root, dispatchId)),
      );
      assert.ok(
        ["failed", "stopped", "unknown"].includes(terminal.payload.outcome),
        `abnormal settlement expected, got ${terminal.payload.outcome}`,
      );
      await waitForDurableValue(() =>
        makeTaskEventReader({ repoId: workspaceId("dispatch-evidence"), rootDir: root })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === String(receipt.runtimeSessionId),
          )
          ? true
          : null,
      );
      const evidenceDir = path.join(root, "harness", packagePath, "artifacts", "dispatches", dispatchId),
        streamPath = path.join(evidenceDir, "stream.jsonl"),
        rolloutPath = path.join(evidenceDir, "provider-rollout.jsonl"),
        tracePath = path.join(evidenceDir, "request-trace.json");
      // Join compaction after the canonical outcome, then wait for the archive's worktree publication.
      await cell.awaitRuntimeOutcome(String(receipt.runtimeSessionId));
      await cell.settlePendingMaterialization("runtime dispatch evidence");
      const streamBody = readFileSync(streamPath, "utf8"),
        rolloutBody = readFileSync(rolloutPath, "utf8"),
        traceBody = readFileSync(tracePath, "utf8");
      for (const body of [streamBody, rolloutBody, traceBody])
        assert.doesNotMatch(body, /sk-provider-secret/u, "no snapshot may carry the provider token");
      assert.match(traceBody, /request-1/u);
      assert.match(traceBody, /turn-1/u);
      assert.deepEqual(
        settlementErrors.filter((line) => /runtime-(?:archive|forensics)|ENOENT/u.test(line)),
        [],
        "settlement errors must fail this test instead of surviving as async noise",
      );
      // Close the cell before purging `.harness/cache` (same order as production repo-purge)
      // so Windows releases open SQLite handles under `.harness/cache` before rmSync runs.
      await cell.close();
      cellClosed = true;
      // The cache purge deletes the whole runtime/dispatches root, including the archived stream
      // that settlement just compacted. The evidence copy lives in the task package and survives.
      const removed = purgeRepoCache(root);
      assert.ok(removed.includes(".harness/runtime/dispatches"), JSON.stringify(removed));
      assert.equal(existsSync(path.join(root, ".harness", "runtime", "dispatches")), false);
      assert.equal(readFileSync(streamPath, "utf8"), streamBody);
      assert.equal(readFileSync(rolloutPath, "utf8"), rolloutBody);
      assert.equal(readFileSync(tracePath, "utf8"), traceBody);
    } finally {
      if (!cellClosed) await cell.close();
      removeTempRepository(root);
    }
  },
);

const incidentBinding = withPolicyGroup({ actor, source: "local" as const }, "admin");

async function withIncidentCell(
  name: string,
  run: (cell: Awaited<ReturnType<typeof openRepoCell>>, rootDir: string) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${name}-`));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cloneGoldenGitRepo(rootDir, { variant: "store" });
    cell = await openRepoCell({
      repoId: workspaceId(name),
      rootDir: canonicalRoot(rootDir),
      ownerId: name,
      now: () => "2026-10-24T06:00:00.000Z",
    });
    await run(cell, rootDir);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
}

function plantNeedsAttentionReceipt(rootDir: string, dispatchId: string): void {
  openDispatchStream(rootDir, {
    dispatchId,
    taskId: "task_incident_owner",
    executionId: "execution_incident_owner",
    runtimeSessionId: `runtime_${dispatchId.slice("dispatch_".length)}`,
    instanceId: "instance-codex",
    startedAt: "2026-10-24T05:56:44.000Z",
    binding: { actor: { principal: { personId: "person-owner" } }, source: "local" },
  });
  appendIncidentActionReceipt(rootDir, dispatchId, {
    pointId: "runtime-incident-worker-stop",
    questionVersion: "runtime-incident-disposition/v1",
    status: "applied",
    selected: "needs_attention",
    action: "needs_attention",
    attention: "question",
    reason: `question: ${dispatchId} needs an owner disposition.`,
    successorDispatchId: null,
    budget: { used: 0, limit: 3, source: "repository" },
    decidedAt: "2026-10-24T05:56:47.000Z",
  });
}

test("runtime-incident-dismiss settles a needs_attention receipt as the owner's no_action", async () => {
  await withIncidentCell("incident-dismiss", async (cell, rootDir) => {
    const dispatchId = "dispatch_0123456789abcdef01234567";
    plantNeedsAttentionReceipt(rootDir, dispatchId);
    const dismissed = await cell.run(
      { kind: "runtime-incident-dismiss", dispatchId, reason: "Owner adjudicated: no resume needed." },
      incidentBinding,
    );
    assert.equal(dismissed.outcome, "applied", JSON.stringify(dismissed));
    assert.equal(dismissed.status, "settled_no_write");
    assert.equal("proof" in dismissed, false);
    // The visible disposition becomes the owner's no_action with the reason; the automatic
    // disposition's history stays in the stream records and the annotation audit copy.
    const receipt = readIncidentActionReceipt(rootDir, dispatchId);
    assert.equal(receipt?.status, "applied");
    assert.equal(receipt?.action, "no_action");
    assert.equal(receipt?.selected, "no_action");
    assert.equal(receipt?.reason, "Owner adjudicated: no resume needed.");
    // Idempotent: a second close of the already-settled receipt changes nothing.
    const again = await cell.run(
      { kind: "runtime-incident-dismiss", dispatchId, reason: "Owner adjudicated: no resume needed." },
      incidentBinding,
    );
    assert.equal(again.outcome, "no_changes", JSON.stringify(again));
    assert.equal(again.status, "settled_no_write");
    assert.equal("proof" in again, false);
    assert.equal(readIncidentActionReceipt(rootDir, dispatchId)?.reason, "Owner adjudicated: no resume needed.");
  });
});

test("runtime-incident-dismiss fail-closes on receipts it cannot settle", async () => {
  await withIncidentCell("incident-dismiss-reject", async (cell, rootDir) => {
    const streamless = "dispatch_111111111111111111111111",
      claimed = "dispatch_222222222222222222222222",
      resumeSettled = "dispatch_333333333333333333333333";
    plantNeedsAttentionReceipt(rootDir, claimed);
    appendIncidentActionReceipt(rootDir, claimed, {
      pointId: "runtime-incident-worker-stop",
      questionVersion: "runtime-incident-disposition/v1",
      status: "claimed",
      decidedAt: "2026-10-24T06:05:00.000Z",
    });
    plantNeedsAttentionReceipt(rootDir, resumeSettled);
    appendIncidentActionReceipt(rootDir, resumeSettled, {
      pointId: "runtime-incident-worker-stop",
      questionVersion: "runtime-incident-disposition/v1",
      status: "applied",
      selected: "resume_original",
      action: "resume",
      attention: null,
      reason: null,
      successorDispatchId: "dispatch_444444444444444444444444",
      budget: { used: 1, limit: 3, source: "repository" },
      decidedAt: "2026-10-24T06:05:00.000Z",
    });
    // cell.run settles coded failures as op_rejected receipts, so each guard asserts the receipt's
    // code rather than a thrown error.
    const streamlessRun = await cell.run(
      { kind: "runtime-incident-dismiss", dispatchId: streamless, reason: "No receipt here." },
      incidentBinding,
    );
    assert.equal(streamlessRun.outcome, "op_rejected", JSON.stringify(streamlessRun));
    assert.equal(streamlessRun.code, "entity_not_found");
    const claimedRun = await cell.run(
      { kind: "runtime-incident-dismiss", dispatchId: claimed, reason: "Claim still in flight." },
      incidentBinding,
    );
    assert.equal(claimedRun.outcome, "op_rejected", JSON.stringify(claimedRun));
    assert.equal(claimedRun.code, "content_not_ready");
    // A receipt whose automatic disposition already launched a successor is not awaiting a ruling;
    // closing it again is a no-op, not an overwrite of the settled resume.
    const settled = await cell.run(
      { kind: "runtime-incident-dismiss", dispatchId: resumeSettled, reason: "Already resumed." },
      incidentBinding,
    );
    assert.equal(settled.outcome, "no_changes", JSON.stringify(settled));
    assert.equal(readIncidentActionReceipt(rootDir, resumeSettled)?.action, "resume");
  });
});

const spendCapDefinition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId: "codex-spend-cap",
  installationId: "installation-codex-spend-cap",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  endpointKind: "custom",
  baseUrlHash: "sha256:289d412cd8961bf0",
  authMode: "api-key",
};
const spendCapInstallation: RuntimeInstallationWitness = {
  installationId: spendCapDefinition.installationId,
  kindId: spendCapDefinition.kindId,
  executablePath: "/opt/witnessed/codex-spend-cap",
  version: "1.0.0",
  observedAt: "2026-10-24T00:00:00.000Z",
};

test("a dispatch over its declared token limit is terminated and settled with the cap reason", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-spend-cap-"));
  const eventuallyValue = <T>(read: () => T | null | Promise<T | null>): Promise<T> => waitForDurableValue(read);
  try {
    cloneGoldenGitRepo(root, { variant: "store" });
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(path.join(root, "harness", "harness.yaml"), "settings:\n  runtime:\n    dispatchUsageLimit: 100\n");
    grantTestPolicyGroups(["person-spend-cap"], "admin");
    let output: ((chunk: string) => void) | null = null,
      terminateCalls = 0;
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-spend-cap"),
      rootDir: canonicalRoot(root),
      ownerId: "spend-cap-test",
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: spendCapDefinition.instanceId,
          name: "Codex Spend Cap",
          kindId: spendCapDefinition.kindId,
          installationId: spendCapDefinition.installationId,
          providerId: spendCapDefinition.providerId,
          models: [spendCapDefinition.model],
          defaultModel: spendCapDefinition.model,
          enabled: true,
          permissionMode: "bypass",
          codex: {
            reasoningEffort: spendCapDefinition.reasoningEffort,
            baseUrl: spendCapDefinition.baseUrl,
            baseUrlConfigured: true,
            wire_api: null,
            requires_openai_auth: null,
            http_headers: null,
          },
          authMode: spendCapDefinition.authMode,
          authState: "configured",
          authReadiness: { status: "ready", code: null, hint: null },
          isolationState: "enforced",
        },
      ],
      prepareRuntimeLaunch: (_instanceId, request) => ({
        definition: spendCapDefinition,
        installation: spendCapInstallation,
        executablePath: spendCapInstallation.executablePath,
        args: ["exec", "--json", "-"],
        env: { HOME: "/isolated/codex-spend-cap/home", OPENAI_API_KEY: "resolved-only-in-daemon" },
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: (_input, persistence) => {
        appendRuntimeWorkerRecord(root, persistence.dispatchId, {
          kind: "process_started",
          occurredAt: "2026-10-24T00:00:01.000Z",
          pid: 4321,
        });
        return {
          pid: 4321,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => {
            terminateCalls += 1;
          },
        };
      },
    });
    try {
      const binding = withPolicyGroup(
          {
            actor: { principal: { personId: "person-spend-cap" }, executor: null },
            source: "local" as const,
          },
          "admin",
        ),
        receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: spendCapDefinition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Consume past the declared limit.",
            taskId: null,
            dispatchKey: "spend-cap-over-limit",
          },
          binding,
        );
      assert.equal(receipt.outcome, "applied");
      assert.equal(
        readDispatchStreamHeaders(root).find((header) => header.dispatchId === receipt.dispatchId)?.tokenLimit,
        100,
      );
      output?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 80, output_tokens: 30 } }) + "\n");
      const settled = await eventuallyValue(async () => {
          const read = await cell.read("repo.agentRuntime.sessions.read", {
            runtimeSessionId: String(receipt.runtimeSessionId),
          });
          return read.session.activity.outcome === "failed" ? read : null;
        }),
        row = await cell.read("repo.agentRuntime.sessions.read", {
          runtimeSessionId: String(receipt.runtimeSessionId),
        });
      assert.equal(terminateCalls, 1);
      assert.equal(settled.session.activity.reasonCode, "runtime_spend_cap_exceeded");
      assert.equal(settled.settlement?.outcome, "failed");
      assert.match(settled.settlement?.reason ?? "", /110 tokens consumed \(limit 100\)/u);
      assert.equal(row.session.activity.outcome, "failed");
    } finally {
      await cell.close();
    }
  } finally {
    removeTempRepository(root);
  }
});
