// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  INITIAL_SETTINGS_V1,
  localSettings,
  resolveHarnessLayout,
  serializeLocalSettings,
} from "@harness-anything/kernel";
import { realizedDecisionBody } from "../../../tools/fixtures/task-plan.mjs";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { probeSuccessExecutable } from "./fixtures/runtime-stub.ts";
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { ScheduleGuiRowDto, SchedulesListResult } from "../src/daemon-host/protocol/schedules-contract.ts";
import {
  fleetEdgeConfigDir,
  readFleetEdgeConfig,
  writeFleetEdgeConfig,
} from "../src/daemon-host/client/fleet-edge-config.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import * as fleetCenterUploadHardeningCases from "./fleet-center-upload-hardening.cases.ts";

function evidence(receipt: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(String(receipt.evidence));
}

async function deniedThenApplied(
  f: Awaited<ReturnType<typeof fleetNodeClaimFixture>>,
  kind: string,
  run: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  f.owners.keycloak.revoke("person-one", "lease-repo", [kind]);
  const before = f.eventCount();
  const denied = await run();
  assert.equal(denied.code, "authorization_denied", JSON.stringify({ kind, denied }));
  assert.equal(f.eventCount(), before, `${kind} denial must not append a canonical event`);
  f.owners.keycloak.permit("person-one", "lease-repo", [kind]);
  const applied = await run();
  assert.equal(applied.outcome, "applied", JSON.stringify({ kind, applied }));
  assert.ok(f.eventCount() > before, `${kind} must reach the canonical writer`);
  return applied;
}

function proposal(title: string) {
  return {
    title,
    question: "Do all edge authored writes reach the same canonical writer?",
    riskTier: "low",
    urgency: "medium",
    vertical: "software/coding",
    preset: "decision-conformance",
    decisionClass: "ordinary",
    appliesTo: { modules: ["daemon"], productLines: [] },
    chosen: [{ id: "CH1", text: "Use the center's authorized command port" }],
    rejected: [{ id: "RJ1", text: "Write the replica", whyNot: "It creates a second writer" }],
    claims: [],
    fulfillments: [],
    body: realizedDecisionBody(title),
  };
}

test(
  "edge authored write forwarding and terminal authorization share one fleet center",
  { timeout: 180_000 },
  async (suite) => {
    const f = await fleetNodeClaimFixture(suite, undefined, undefined, undefined, undefined, true);
    const vertical = await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuthFixture());
    assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));
    await waitForFleetPublication(f.host, "lease-repo", String(vertical.opId), localAuthFixture());

    await suite.test(
      "edge task forwarding resolves a relative CA from the edge config directory",
      { timeout: 90_000 },
      async (t) => {
        const relativeEdge = await fleetEdgeHostFixture(t, f, {
          name: "relative-ca-edge",
          beforeOpen: (_edgeRoot, edgeUser) => {
            const configDir = fleetEdgeConfigDir(edgeUser, "lease-repo"),
              config = readFleetEdgeConfig(edgeUser, "lease-repo")!;
            writeFileSync(path.join(configDir, "center-ca.pem"), readFileSync(path.join(f.root, "tls.crt")));
            writeFleetEdgeConfig(edgeUser, "lease-repo", { ...config, caPath: "center-ca.pem" });
          },
        });
        const receipt = await relativeEdge.command({
          kind: "fact-record",
          statement: "Relative CA paths use the edge config directory.",
          evidenceSource: "test:fleet-authored-write",
          confidence: "high",
          memoryClass: "semantic",
        });
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      },
    );

    // Open the shared edge after relativeEdge has closed so both never contend for node-one's replication slot.
    const edge = await fleetEdgeHostFixture(suite, f);

    await suite.test(
      "edge fact reclassification, archive and unarchive carry real payloads and center authorization",
      { timeout: 90_000 },
      async () => {
        await deniedThenApplied(f, "fact-type-register", () =>
          edge.command({
            kind: "fact-type-register",
            registersDomainType: "edge-routing",
            statement: "Registered Fact domain type: edge-routing",
            evidenceSource: "test:fleet-authored-write",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
          }),
        );
        const recorded = await deniedThenApplied(f, "fact-record", () =>
          edge.command({
            kind: "fact-record",
            statement: "Edge fact writes use the center writer.",
            evidenceSource: "test:fleet-authored-write",
            confidence: "high",
            memoryClass: "semantic",
          }),
        );
        const factId = String(evidence(recorded).factId);
        for (const action of [
          { kind: "fact-reclassify", factId, domainTypes: ["edge-routing"], rationale: "Record the verified domain." },
          { kind: "fact-archive", factId, reason: "The observed experiment finished." },
          { kind: "fact-unarchive", factId, reason: "The observation is useful again." },
        ])
          await deniedThenApplied(f, action.kind, () => edge.command(action));
        const shown = await f.host.run("lease-repo", { kind: "fact-show", factId }, localAuthFixture());
        const fact = evidence(shown).fact as Record<string, unknown>;
        assert.deepEqual(fact.domainTypes, ["edge-routing"]);
        assert.equal(fact.archived, false);
      },
    );

    await suite.test(
      "edge task archive and reopen preserve real lifecycle and center denial",
      { timeout: 90_000 },
      async () => {
        assert.equal(
          (await edge.command({ kind: "task-create", taskId: "task-edge-archive", title: "Archive from the edge" }))
            .outcome,
          "applied",
        );
        for (const action of [
          {
            kind: "task-amend",
            taskId: "task-edge-archive",
            patches: [{ field: "title", value: "Amended on the edge" }],
          },
          { kind: "task-archive", taskId: "task-edge-archive", reason: "Pause the obsolete package." },
          { kind: "task-reopen", taskId: "task-edge-archive", reason: "Resume the package." },
        ])
          await deniedThenApplied(f, action.kind, () => edge.command(action));
        const shown = evidence(
          await f.host.run("lease-repo", { kind: "task-show", taskId: "task-edge-archive" }, localAuthFixture()),
        );
        assert.equal((shown.task as Record<string, unknown>).title, "Amended on the edge");
        assert.equal((shown.task as Record<string, unknown>).packageDisposition, "active");
      },
    );

    await suite.test(
      "edge decision proposal, amend, claims and review reach the center with authorization intact",
      { timeout: 90_000 },
      async (t) => {
        // Propose through the ordinary GUI RPC; subsequent commands use the same fleet wire as the CLI.
        let id = 100;
        const rpc = async (method: string, payload: Record<string, unknown>) => {
          const response = await edge.rpc.handle({
            jsonrpc: "2.0",
            id: ++id,
            method,
            params: { repo: { repoId: "lease-repo" }, payload },
          });
          assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
          return response.result as Record<string, unknown>;
        };
        const proposed = await deniedThenApplied(f, "decision-propose", () =>
          rpc("repo.decision.propose", proposal("Edge decision")),
        );
        const decisionId = String(evidence(proposed).decisionId);
        const original = evidence(
          await f.host.run("lease-repo", { kind: "decision-show", decisionId }, localAuthFixture()),
        );
        const originalDigest = String((original.decision as Record<string, unknown>).currentReviewContentDigest);
        for (const action of [
          {
            kind: "decision-amend",
            decisionId,
            reason: "Clarify the center route.",
            title: "Edge decision amended",
            standingPolicy: false,
            fulfillments: [],
            sets: [],
            appends: [],
          },
          {
            kind: "decision-claim-add",
            decisionId,
            claimId: "C1",
            text: "The command crosses the fleet port.",
            loadBearing: false,
          },
          { kind: "decision-claim-fulfill", decisionId, claimId: "C1", mode: "evidenced" },
        ])
          await deniedThenApplied(f, action.kind, () => edge.command(action));
        const shown = evidence(
          await f.host.run("lease-repo", { kind: "decision-show", decisionId }, localAuthFixture()),
        );
        const decision = shown.decision as Record<string, unknown>;
        assert.equal(decision.title, "Edge decision amended");
        const reviewContentDigest = String(decision.currentReviewContentDigest);
        f.owners.keycloak.revoke("person-one", "lease-repo", ["decision-dispatch-review"]);
        const beforeDispatch = f.eventCount();
        const dispatchPayload = { decisionId, expectedDigest: reviewContentDigest };
        assert.equal((await rpc("repo.decision.dispatchReview", dispatchPayload)).code, "authorization_denied");
        assert.equal(f.eventCount(), beforeDispatch);
        f.owners.keycloak.permit("person-one", "lease-repo", ["decision-dispatch-review"]);
        assert.notEqual(originalDigest, reviewContentDigest, "the amendment invalidates the original content cut");
        const stale = await rpc("repo.decision.dispatchReview", { decisionId, expectedDigest: originalDigest });
        assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
        assert.equal(stale.code, "version_conflict", JSON.stringify(stale));
        assert.equal(f.eventCount(), beforeDispatch, "stale content must not record a dispatch");
        // Keep this center Cell and edge connection: a business refusal must leave its writer usable.
        const afterStale = await rpc("repo.decision.propose", proposal("Valid write after stale digest"));
        assert.equal(afterStale.outcome, "applied", JSON.stringify(afterStale));
        assert.ok(f.eventCount() > beforeDispatch, "the same center writer must accept the next valid write");
        const beforeCurrentDispatch = f.eventCount();
        const dispatch = await rpc("repo.decision.dispatchReview", dispatchPayload);
        assert.equal(dispatch.code, "agent_runtime_unavailable", JSON.stringify(dispatch));
        assert.match(String(dispatch.rejectionExplanation), /no enabled instance/u);
        assert.equal(f.eventCount(), beforeCurrentDispatch, "the center requires an available runtime before dispatch");
        for (const operation of ["reject", "defer"]) {
          const other = await rpc("repo.decision.propose", proposal(`Edge GUI ${operation}`));
          assert.equal(other.outcome, "applied", JSON.stringify(other));
          await deniedThenApplied(f, `decision-${operation}`, () =>
            rpc(`repo.decision.${operation}`, {
              decisionId: String(evidence(other).decisionId),
              reason: `Human chooses to ${operation} the proposal.`,
            }),
          );
        }
        // Independent human reviewer on the center; the edge proposer cannot self-review.
        const reportRef = `decisions/decision-${decisionId}/artifacts/reports/edge-independent.md`;
        const reportPath = path.join(f.repo, "harness", reportRef);
        mkdirSync(path.dirname(reportPath), { recursive: true });
        writeFileSync(
          reportPath,
          "# Independent review\n\nThe edge command has the same center authorization boundary.\n",
        );
        const changesReportRef = `decisions/decision-${decisionId}/artifacts/reports/edge-changes.md`;
        writeFileSync(
          path.join(f.repo, "harness", changesReportRef),
          "# Changes requested\n\nClarify the recorded tradeoff.\n",
        );
        const published = await f.host.run(
          "lease-repo",
          { kind: "doc-submit", paths: [reportRef, changesReportRef] },
          localAuthFixture(),
        );
        assert.equal(published.outcome, "applied", JSON.stringify(published));
        await waitForFleetPublication(f.host, "lease-repo", String(published.opId), localAuthFixture());
        const review = {
          kind: "decision-review",
          decisionId,
          reviewId: "review-edge-independent",
          reviewContentDigest,
          verdict: "approved",
          reason: "The current content was independently reviewed.",
          findings: [],
          evidenceChecked: [],
          reportRef,
        };
        f.owners.keycloak.revoke("person-one", "lease-repo", ["decision-review"]);
        const beforeReview = f.eventCount();
        const denied = await edge.command(review);
        assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
        assert.equal(f.eventCount(), beforeReview);
        f.owners.keycloak.permit("person-one", "lease-repo", ["decision-review"]);
        const selfReview = await edge.command(review);
        assert.equal(selfReview.outcome, "op_rejected", JSON.stringify(selfReview));
        assert.equal(f.eventCount(), beforeReview, "forwarding must retain review independence");
        const reviewer = await fleetEdgeHostFixture(t, f, {
          name: "reviewer",
          nodeId: "center-node",
          personId: "person-center",
        });
        const requested = await reviewer.command({
          ...review,
          reviewId: "review-edge-changes",
          verdict: "changes_requested",
          findings: [{ findingId: "G1", text: "Clarify the tradeoff." }],
          reportRef: changesReportRef,
        });
        assert.equal(requested.outcome, "applied", JSON.stringify(requested));
        await deniedThenApplied(f, "decision-respond-review", () =>
          rpc("repo.decision.respondReview", {
            decisionId,
            responses: [
              {
                reviewId: "review-edge-changes",
                findingId: "G1",
                disposition: "rebut",
                rationale: "The owner explicitly accepts this tradeoff.",
                amendmentRef: null,
              },
            ],
          }),
        );
        await deniedThenApplied(f, "decision-override-review", () =>
          rpc("repo.decision.overrideReview", {
            decisionId,
            reviewContentDigest,
            reviewIds: ["review-edge-changes"],
            reason: "The authenticated human accepts the documented tradeoff.",
          }),
        );
        const reviewed = await reviewer.command(review);
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const accepted = await deniedThenApplied(f, "decision-accept", () =>
          rpc("repo.decision.accept", {
            decisionId,
            rationale: "The independent reviewer approved this cut.",
            judgmentOnlyRationale: "Routing is verified by integration evidence.",
            reviewId: review.reviewId,
            expectedDigest: reviewContentDigest,
          }),
        );
        assert.equal(
          (await edge.command({ kind: "task-create", taskId: "task-edge-reckon", title: "Coverage evidence" })).outcome,
          "applied",
        );
        // Acceptance records the initial owner assignment; consume that real cut rather than inventing a revision.
        const assigned = await deniedThenApplied(f, "decision-assign", () =>
          edge.command({
            kind: "decision-assign",
            decisionId,
            personId: "person-center",
            expectedVersion: accepted.revision,
          }),
        );
        await deniedThenApplied(f, "decision-unassign", () =>
          edge.command({ kind: "decision-unassign", decisionId, expectedVersion: assigned.revision }),
        );
        for (const action of [
          { kind: "decision-reckon", decisionId, taskId: "task-edge-reckon" },
          { kind: "decision-transition", decisionId, targetState: "outcome_retired", dryRun: false },
        ])
          await deniedThenApplied(f, action.kind, () => edge.command(action));
      },
    );

    await suite.test(
      "edge distillation uses canonical source files and promotes through center authorization",
      { timeout: 90_000 },
      async () => {
        assert.equal(
          (await edge.command({ kind: "task-create", taskId: "task-edge-distill", title: "Distill evidence" })).outcome,
          "applied",
        );
        // File references name center workspace evidence; edge-only source files must be published first.
        const source = "harness/context/distill-source.md";
        mkdirSync(path.dirname(path.join(f.repo, source)), { recursive: true });
        writeFileSync(
          path.join(f.repo, source),
          "# Measured observation\n\nThe canonical writer accepted the experiment.\n",
        );
        const action = { kind: "distill-candidate", taskId: "task-edge-distill", inputPath: source };
        f.owners.keycloak.revoke("person-one", "lease-repo", [action.kind]);
        const before = f.eventCount();
        assert.equal((await edge.command(action)).code, "authorization_denied");
        assert.equal(f.eventCount(), before);
        f.owners.keycloak.permit("person-one", "lease-repo", [action.kind]);
        const candidate = await edge.command(action);
        assert.equal(candidate.outcome, "applied", JSON.stringify(candidate));
        const candidatePath = String(evidence(candidate).candidatePath);
        assert.equal(existsSync(path.join(f.repo, candidatePath)), true, "the center owns the generated candidate");
        await deniedThenApplied(f, "distill-promote", () =>
          edge.command({
            kind: "distill-promote",
            taskId: "task-edge-distill",
            candidatePath,
            statement: "The canonical writer accepted the experiment.",
            confidence: "high",
            memoryClass: "semantic",
          }),
        );
      },
    );

    await suite.test(
      "authored task mutations forward with the center authorization boundary",
      { timeout: 90_000 },
      async () => {
        const created = await f.host.run(
          "lease-repo",
          { kind: "task-create", taskId: "edge-authored-task", title: "Before edge amendment" },
          localAuthFixture(),
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const amended = await edge.host.run(
          "lease-repo",
          {
            kind: "task-amend",
            taskId: "edge-authored-task",
            patches: [{ field: "title", value: "After edge amendment" }],
          },
          localAuthFixture(),
        );
        assert.equal(amended.outcome, "applied", JSON.stringify(amended));
        const shown = await f.host.run(
          "lease-repo",
          { kind: "task-show", taskId: "edge-authored-task" },
          localAuthFixture(),
        );
        assert.equal(JSON.parse(String(shown.evidence)).task.title, "After edge amendment");
        f.owners.keycloak.revoke("person-one", "lease-repo", ["task-amend"]);
        try {
          const beforeDenied = f.eventCount();
          const denied = await edge.host.run(
            "lease-repo",
            {
              kind: "task-amend",
              taskId: "edge-authored-task",
              patches: [{ field: "title", value: "Denied amendment" }],
            },
            localAuthFixture(),
          );
          assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
          assert.equal(f.eventCount(), beforeDenied);
        } finally {
          f.owners.keycloak.permit("person-one", "lease-repo", ["task-amend"]);
        }
      },
    );

    // Run last in the shared suite because it switches the center repo mode to remote-center.
    await suite.test(
      "terminals stay on the addressed edge or center daemon and preserve authorization",
      { timeout: 90_000 },
      async () => {
        const payload = {
          idempotencyKey: "node-terminal",
          backend: "direct-pty",
          cwd: { scope: "repo-root" },
          shellProfileId: "default",
        };
        const before = f.eventCount();
        const spawned = await edge.host.terminalAction(
          "lease-repo",
          "repo.terminal.spawn",
          payload,
          localAuthFixture(),
        );
        assert.equal(spawned.ok, true, JSON.stringify(spawned));
        const sessionId = String(spawned.sessionId);
        assert.equal(
          (
            await edge.host.terminalAction(
              "lease-repo",
              "repo.terminal.input",
              { sessionId, daemonGeneration: spawned.daemonGeneration, clientSeq: 1, utf8: "echo __EDGE_TERMINAL__\r" },
              localAuthFixture(),
            )
          ).acceptedThrough,
          1,
        );
        assert.equal(
          (
            await edge.host.terminalAction(
              "lease-repo",
              "repo.terminal.resize",
              { sessionId, cols: 100, rows: 31 },
              localAuthFixture(),
            )
          ).state,
          "running",
        );
        assert.equal(
          (
            await edge.host.terminalAction(
              "lease-repo",
              "repo.terminal.terminate",
              { sessionId, confirmed: true },
              localAuthFixture(),
            )
          ).state,
          "exited",
        );
        assert.equal(f.eventCount(), before, "PTY control never writes the center ledger");
        await assert.rejects(
          edge.host.terminalAction(
            "lease-repo",
            "repo.terminal.spawn",
            { ...payload, idempotencyKey: "node-denied" },
            { transportKind: "fleet-tls", nodePrincipal: { nodeId: "node-one", personId: "person-one" } },
          ),
          { code: "repo_mode_read_only" },
        );
        f.owners.keycloak.revoke("person-one", "lease-repo", ["terminal-spawn"]);
        await assert.rejects(
          edge.host.terminalAction(
            "lease-repo",
            "repo.terminal.spawn",
            { ...payload, idempotencyKey: "permission-denied" },
            localAuthFixture(),
          ),
          { code: "authorization_denied" },
        );
        for (const mode of ["local", "remote-center"] as const) {
          if (mode === "remote-center")
            await f.host.admin({ kind: "update", repoId: "lease-repo", mode }, localAuthFixture());
          assert.equal(f.host.status().repos.find((repo) => repo.repoId === "lease-repo")?.mode, mode);
          const center = await f.host.terminalAction(
            "lease-repo",
            "repo.terminal.spawn",
            { ...payload, idempotencyKey: mode },
            localAuthFixture(),
          );
          assert.equal(center.ok, true, JSON.stringify(center));
          assert.equal(
            (
              await f.host.terminalAction(
                "lease-repo",
                "repo.terminal.terminate",
                { sessionId: center.sessionId, confirmed: true },
                localAuthFixture(),
              )
            ).state,
            "exited",
          );
        }
      },
    );
  },
);

test("edge repository and GUI write RPCs reach the same center command port", { timeout: 90_000 }, async (t) => {
  const installation = {
    installationId: "host-forward-codex",
    kindId: "codex" as const,
    executablePath: process.execPath,
    version: "1.0.0",
    observedAt: "2026-11-01T00:00:00.000Z",
  };
  const nodeWrites: string[] = [];
  const f = await fleetNodeClaimFixture(
    t,
    (run) =>
      async (...args) => {
        if (args[2].nodePrincipal?.nodeId === "node-one") nodeWrites.push(args[1].kind);
        return run(...args);
      },
    undefined,
    undefined,
    undefined,
    false,
    { runtimeDiscover: async () => [installation] },
  );
  await registerFixtureRuntimeInstance(f.host, "lease-repo", localAuthFixture(), {
    instanceId: installation.installationId,
    name: "Host forward Codex",
    kindId: "codex",
    installationId: installation.installationId,
    providerId: "openai",
    models: ["gpt-5.6-sol"],
    authMode: "subscription",
  });
  const declaration = {
    schema: "agent-declaration/v1",
    id: "host-forward-agent",
    name: "Host forward agent",
    instructions: "Implement the assigned task and record verified evidence.",
    runtimes: [{ type: "codex" }],
  };
  // Validate the declaration and runtime selection independently of the new route.
  const control = await f.host.run(
    "lease-repo",
    {
      kind: "agent-install",
      declaration: { ...declaration, id: "host-forward-control" },
      expectedVersion: 0,
    },
    localAuthFixture(),
  );
  assert.equal(control.outcome, "applied", JSON.stringify(control));
  const edge = await fleetEdgeHostFixture(t, f);
  let id = 100;
  const rpc = async (method: string, payload: Record<string, unknown>) => {
    const response = await edge.rpc.handle({
      jsonrpc: "2.0",
      id: ++id,
      method,
      params: { repo: { repoId: "lease-repo" }, payload },
    });
    assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
    return response.result as Record<string, unknown>;
  };
  const before = f.eventCount();
  const generic = await rpc("repo.task.run", { action: { kind: "agent-install", declaration, expectedVersion: 0 } });
  assert.equal(generic.outcome, "applied", JSON.stringify(generic));
  const gui = await rpc("repo.agent.entity.write", {
    declaration: { ...declaration, id: "gui-forward-agent" },
    expectedVersion: 0,
  });
  assert.equal(gui.outcome, "applied", JSON.stringify(gui));
  assert.equal(f.eventCount(), before + 2);
  assert.deepEqual(nodeWrites, ["agent-install", "agent-install"]);
  const beforeDenied = f.eventCount();
  const nodeRefused = await edge.host.run(
    "lease-repo",
    { kind: "agent-install", declaration },
    { transportKind: "fleet-tls", nodePrincipal: { nodeId: "node-one", personId: "person-one" } },
  );
  assert.equal(nodeRefused.code, "repo_mode_read_only", JSON.stringify(nodeRefused));
  const runtimeRefused = await edge.host.run(
    "lease-repo",
    { kind: "agent-install", declaration },
    {
      ...auth,
      executionPrincipal: {
        personId: "person-one",
        repoId: "lease-repo",
        runtimeSessionId: "runtime-unrelayed",
        dispatchId: "dispatch-unrelayed",
        taskId: "task-unrelayed",
        executionId: "exe-unrelayed",
        role: "implementation",
        source: { kind: "node", nodeId: "node-one" },
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    },
  );
  assert.equal(runtimeRefused.code, "execution_credential_rejected", JSON.stringify(runtimeRefused));
  assert.equal(f.eventCount(), beforeDenied, "node calls do not loop and runtime identity never falls back to a human");
  f.owners.keycloak.revoke("person-one", "lease-repo", ["agent-install"]);
  const denied = await rpc("repo.agent.entity.write", {
    declaration: { ...declaration, id: "denied-gui-agent" },
    expectedVersion: 0,
  });
  assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
  assert.equal(f.eventCount(), beforeDenied);
  const scheduled = await rpc("repo.schedule.create", {
    scheduleId: "gui-forward-schedule",
    name: "GUI forward schedule",
    mode: "detect",
    everyMs: 300_000,
    agentId: declaration.id,
    mission: "Check the task's recorded evidence.",
    idempotencyKey: "gui-forward-schedule",
  });
  assert.equal(scheduled.outcome, "applied", JSON.stringify(scheduled));
  const plane = parseDaemonReadResult(
    "repo.projection.read",
    await edge.host.read("lease-repo", "repo.projection.read", { name: "schedule-plane" }, localAuthFixture()),
  ).projection as SchedulesListResult;
  assert.equal(plane.repoMode, "remote-edge");
  assert.equal(plane.actions.create.available, true, "the GUI offers the same center route that just succeeded");
  const row = plane.schedules.find((candidate) => candidate.scheduleId === "gui-forward-schedule") as ScheduleGuiRowDto;
  assert.ok(row);
  for (const facet of [row.actions.edit, row.actions.delete, row.actions.disable])
    assert.equal(facet.available, true, JSON.stringify(facet));
  assert.deepEqual(row.actions.enable, { available: false, code: "no_changes", nextAction: "no_changes" });
  const runtimeSchedule = await edge.host.run(
    "lease-repo",
    { kind: "schedule-disable", scheduleId: "gui-forward-schedule", idempotencyKey: "runtime-cannot-borrow-session" },
    { ...auth, executionCredential: "unverified-runtime-secret" },
  );
  assert.equal(runtimeSchedule.code, "execution_credential_rejected", JSON.stringify(runtimeSchedule));
  const beforeDoc = f.eventCount();
  const docWrite = await edge.host.run(
    "lease-repo",
    { kind: "doc-submit", taskId: "task-without-document-mirror" },
    localAuthFixture(),
  );
  assert.equal(docWrite.code, "mirror_missing", "document writes require a materialized mirror before submission");
  assert.equal(f.eventCount(), beforeDoc, "the common RPC must not write the document center");
  const unconfigured = await fleetEdgeHostFixture(t, f, { name: "unconfigured", writeEdgeConfig: false });
  const beforeUnconfigured = f.eventCount();
  const unconfiguredWrite = () =>
    unconfigured.host.run("lease-repo", { kind: "agent-install", declaration }, localAuthFixture());
  assert.equal(
    (await unconfiguredWrite()).code,
    "fleet_edge_config_invalid",
    "a registered edge requires its configuration",
  );
  writeFleetEdgeConfig(unconfigured.edgeUser, "lease-repo", {
    ...unconfigured.config,
    repoId: "different-repository",
  });
  assert.equal(
    (await unconfiguredWrite()).code,
    "fleet_edge_config_invalid",
    "config cannot forward another namespace",
  );
  assert.equal(f.eventCount(), beforeUnconfigured);
});

test(
  "edge runs decision-dispatch-review against an unmaterialized zero-instance center and settles on remote decision-review upload",
  { timeout: 120_000 },
  async (t) => {
    const probeRoot = mkdtempSync(path.join(tmpdir(), "ha-edge-decision-probe-"));
    t.after(() => removeTempRepository(probeRoot));
    const installation: RuntimeInstallationWitness = {
        installationId: "edge-decision-codex-installation",
        kindId: "codex",
        executablePath: probeSuccessExecutable(probeRoot),
        version: "1.0.0",
        observedAt: "2026-11-02T00:00:00.000Z",
      },
      runtime = {
        instanceId: "edge-decision-codex",
        name: "Edge Decision Codex",
        kindId: installation.kindId,
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        codex: { reasoningEffort: "medium" },
        authMode: "subscription",
      },
      // Center intentionally has zero local runtime instances and stays unmaterialized (policy: "none").
      f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true, {}, async (repoRoot) => {
        const layout = resolveHarnessLayout(repoRoot);
        mkdirSync(path.dirname(layout.settingsLocalPath), { recursive: true });
        writeFileSync(
          layout.settingsLocalPath,
          serializeLocalSettings(localSettings({ ...INITIAL_SETTINGS_V1, nodeTaskMaterializationPolicy: "none" })),
        );
      }),
      localAuth = localAuthFixture(),
      waitForUnmaterializedCenter = async (opId: string) => {
        const receipt = await f.host.run(
          "lease-repo",
          { kind: "receipt-show", opId, waitFor: ["worktree_visible"], timeoutMs: 5_000 },
          localAuth,
        );
        assert.equal(receipt.wait?.state, "satisfied", JSON.stringify(receipt));
      };
    const vertical = await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuth);
    assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));
    await waitForUnmaterializedCenter(String(vertical.opId));

    const proposed = await f.host.run(
      "lease-repo",
      {
        kind: "decision-propose",
        jsonInput: JSON.stringify({
          title: "Edge decision review direction",
          question: "Should edge nodes dispatch decision reviewers without center materialization?",
          riskTier: "medium",
          urgency: "high",
          vertical: "software/coding",
          preset: "create-work",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Run decision reviewers on edges and verify claims at center" }],
          rejected: [{ id: "RJ1", text: "Require center instances", whyNot: "Pure-PG centers have no instances" }],
          claims: [],
          fulfillments: [],
        }),
        body: realizedDecisionBody("Edge decision review direction"),
      },
      localAuth,
    );
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    await waitForUnmaterializedCenter(String(proposed.opId));
    const decisionId = String((JSON.parse(String(proposed.evidence)) as Record<string, unknown>).decisionId),
      centerDecisionDir = path.join(f.repo, "harness", "decisions", `decision-${decisionId}`);
    assert.equal(existsSync(path.join(centerDecisionDir, "decision.md")), false);

    let launchCount = 0;
    const reviewTasks: Promise<void>[] = [],
      activeChildren: ChildProcess[] = [];
    t.after(async () => {
      for (const child of activeChildren)
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await Promise.allSettled(reviewTasks);
    });

    const edgeHolder: { current?: Awaited<ReturnType<typeof fleetEdgeHostFixture>> } = {};
    const edge = (edgeHolder.current = await fleetEdgeHostFixture(t, f, {
      runtimeDiscover: () => [installation],
      runtimeLaunch: (prepared, persistence) => {
        launchCount += 1;
        let output: ((chunk: string) => void) | undefined,
          exit: ((code: number | null) => void) | undefined,
          outputReady = false,
          exitReady = false;
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
          detached: true,
          stdio: ["ignore", "ignore", "ignore"],
        });
        activeChildren.push(child);
        const startReviewTurn = () => {
          if (!outputReady || !exitReady) return;
          reviewTasks.push(
            (async () => {
              try {
                assert.equal(existsSync(path.join(prepared.cwd, "decision.md")), true);
                assert.equal(existsSync(path.join(centerDecisionDir, "decision.md")), false);
                const executionCredential = prepared.env.HARNESS_EXECUTION_CREDENTIAL;
                assert.ok(executionCredential, "edge reviewer launch must receive executionCredential");
                const dispatchMatch = /review-(dispatch_[a-f0-9]{24})/u.exec(prepared.prompt),
                  digestMatch = /reviewContentDigest\s+(sha256:[a-f0-9]{64})/u.exec(prepared.prompt);
                assert.ok(dispatchMatch?.[1], `prompt must name dispatch review id: ${prepared.prompt}`);
                assert.ok(digestMatch?.[1], `prompt must name reviewContentDigest: ${prepared.prompt}`);
                const dispatchId = dispatchMatch[1]!,
                  reviewId = `review-${dispatchId}`,
                  reviewContentDigest = digestMatch[1]!,
                  reportRel = `decisions/decision-${decisionId}/artifacts/reports/${dispatchId}.md`,
                  packetRel = `decisions/decision-${decisionId}/artifacts/reports/${dispatchId}.json`;
                mkdirSync(path.join(prepared.cwd, "artifacts", "reports"), { recursive: true });
                writeFileSync(
                  path.join(prepared.cwd, "artifacts", "reports", `${dispatchId}.md`),
                  `# Independent Decision Review (${decisionId})\n\nChecked edge replica cut ${reviewContentDigest}.\n`,
                );
                writeFileSync(
                  path.join(prepared.cwd, "artifacts", "reports", `${dispatchId}.json`),
                  JSON.stringify(
                    {
                      reviewId,
                      reviewContentDigest,
                      verdict: "approved",
                      reason: "Remote edge reviewer verified the decision cut.",
                      findings: [],
                      evidenceChecked: [`harness/${reportRel}`],
                      reportRef: `harness/${reportRel}`,
                    },
                    null,
                    2,
                  ),
                );

                // Negative enforcement checks using the live edge reviewer credential
                for (const deniedAction of [
                  { kind: "decision-accept", decisionId, rationale: "forged arbiter attempt" },
                  { kind: "decision-dispatch-review", decisionId },
                  {
                    kind: "decision-review",
                    decisionId,
                    reviewId: "review-forged",
                    reviewContentDigest,
                    verdict: "approved",
                    reason: "forged id",
                    findings: [],
                    evidenceChecked: ["forged"],
                    reportRef: `harness/${reportRel}`,
                  },
                ]) {
                  try {
                    const denied = await edgeHolder.current!.command(deniedAction, executionCredential);
                    assert.equal(denied.ok, false, JSON.stringify(denied));
                    assert.match(JSON.stringify(denied), /execution_credential_rejected/u);
                  } catch (error) {
                    assert.match(String(error), /execution_credential_rejected/u);
                  }
                }

                const recorded = await edgeHolder.current!.command(
                  { kind: "decision-review", decisionId, fromFile: `harness/${packetRel}` },
                  executionCredential,
                );
                assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));

                output?.(
                  `${JSON.stringify({ type: "thread.started", thread_id: `edge-decision-${dispatchId}` })}\n` +
                    `${JSON.stringify({ type: "item.completed", item: { id: "msg", type: "agent_message", text: "Decision review recorded." } })}\n` +
                    `${JSON.stringify({ type: "turn.completed" })}\n`,
                );
                if (child.exitCode === null && child.signalCode === null) {
                  const closed = new Promise<void>((resolve) => child.once("exit", () => resolve()));
                  child.kill("SIGTERM");
                  await closed;
                }
                // Windows stop proof is the witnessed job. The launcher double has no Job Object;
                // a missing name means every member is already gone.
                recordStoppedFixtureContainment(persistence, child.pid!);
                exit?.(0);
              } catch (error) {
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
                exit?.(1);
                throw error;
              }
            })(),
          );
        };
        if (!child.pid) throw new Error("edge decision reviewer child pid unavailable");
        return {
          pid: child.pid,
          onOutput: (listener) => {
            output = listener;
            outputReady = true;
            startReviewTurn();
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            exit = listener;
            exitReady = true;
            startReviewTurn();
          },
          release: () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          },
          terminate: () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          },
        };
      },
    }));

    await registerFixtureRuntimeInstance(edge.host, "lease-repo", localAuth, runtime, { allowHost: f.host });
    const dispatched = await edge.command({ kind: "decision-dispatch-review", decisionId });
    assert.equal(dispatched.outcome, "applied", JSON.stringify(dispatched));
    const dispatchRow = ((dispatched.dispatches as Record<string, unknown>[]) ?? [])[0]!;
    assert.equal(dispatchRow.outcome, "dispatched", JSON.stringify(dispatched));
    const dispatchId = String(dispatchRow.dispatchId),
      runtimeSessionId = String(dispatchRow.runtimeSessionId);

    await Promise.all(reviewTasks);
    await f.host.awaitRuntimeSessions(
      "lease-repo",
      { runtimeSessionIds: [runtimeSessionId] },
      { ...localAuth, connectionSignal: AbortSignal.timeout(30_000) },
    );
    const settled = (await f.host.read(
      "lease-repo",
      "repo.agentRuntime.sessions.read",
      { runtimeSessionId },
      localAuth,
    )) as { readonly session?: { readonly liveness?: string; readonly activity?: { readonly outcome?: string } } };
    assert.equal(settled.session?.liveness, "exited", JSON.stringify(settled));
    assert.equal(settled.session?.activity?.outcome, "succeeded", JSON.stringify(settled));

    const shown = await f.host.run("lease-repo", { kind: "decision-show", decisionId }, localAuth),
      shownDecision = JSON.parse(String(shown.evidence)) as {
        readonly decision?: { readonly reviews?: Record<string, unknown>[] };
      },
      reviews = shownDecision.decision?.reviews ?? [];
    assert.equal(
      reviews.some((review) => review.reviewId === `review-${dispatchId}` && review.verdict === "approved"),
      true,
      JSON.stringify(reviews),
    );
    assert.equal(existsSync(path.join(centerDecisionDir, "decision.md")), false);
    assert.equal(existsSync(path.join(centerDecisionDir, "artifacts", "reports", `${dispatchId}.md`)), false);

    // Repeating decision-dispatch-review returns already_dispatched and spawns no second reviewer.
    const replayed = await edge.command({ kind: "decision-dispatch-review", decisionId });
    assert.equal(replayed.outcome, "applied", JSON.stringify(replayed));
    assert.equal(((replayed.dispatches as Record<string, unknown>[]) ?? [])[0]?.outcome, "already_dispatched");
    assert.equal(launchCount, 1);
  },
);

// Consolidated from fleet-center-upload-hardening.integration.test.ts
test(
  "upload begin and chunk require the node owner's repository-read grant",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_1,
);
test(
  "a chunk may never write past the declared upload size",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_2,
);
test(
  "upload declarations above the wire bound are invalid frames",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_3,
);
test(
  "one node cannot hold more than its share of active uploads across sessions",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_4,
);
test(
  "an unauthenticated connection is cut after the hello window",
  { timeout: 15_000 },
  fleetCenterUploadHardeningCases.case_5,
);
test(
  "rotating the claimed node id cannot refill the hello failure budget",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_6,
);
test(
  "a third party's failed hellos do not lock a node out from another source",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_7,
);
test(
  "completed uploads release recovery capacity while finish replay remains idempotent",
  { timeout: 60_000 },
  fleetCenterUploadHardeningCases.case_8,
);
test(
  "startup heals 64 historical completed records and preserves an interrupted durable prefix",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_9,
);
test(
  "recovery window errors and center status name receiving and staged occupancy",
  { timeout: 30_000 },
  fleetCenterUploadHardeningCases.case_10,
);
test(
  "a retried command stages the same claim identity and replays at the center",
  { timeout: 60_000 },
  fleetCenterUploadHardeningCases.case_11,
);
test(
  "each attempt-scoped publish keeps its own claim for identical bytes",
  { timeout: 60_000 },
  fleetCenterUploadHardeningCases.case_12,
);
