// harness-test-tier: integration
import test, { describe } from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDaemonHost, type DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { makeTaskEventReader, makeTaskProjection, projectDecisionReadiness } from "@harness-anything/storage";
import {
  readDaemonRegistry,
  reviewDigest,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  INITIAL_SETTINGS_V1,
  SETTINGS_DECLARATION_RUNTIME,
  settingsUpdateInputFields,
} from "@harness-anything/kernel";
import { WRITE_RECEIPT_SCHEMA } from "@harness-anything/kernel/internal/domain/receipt-domain-registry";
import { validateWriteReceipt } from "../../kernel/test/contracts/receipt-acceptance.fixtures.ts";
import {
  canonicalRoot,
  validateDaemonTaskSnapshotList,
  workspaceId,
  actionForDaemonMethod,
  daemonActionRoutes,
  daemonProtocolCommands,
  isDaemonActionRoute,
  isNamedActionRoute,
  parseDaemonRpcParams,
  serializeDaemonRpcCall,
  validateDaemonDecisionList,
  validateDaemonGuiCommandReceipt,
  validateDaemonRelationGraph,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import {
  withPolicyGroup,
  signInPolicyTestUser,
  provisionPolicyTestRepository,
  policyTestCenter,
} from "./keycloak-policy.fixtures.ts";
import { realizeTaskPlanFixture, createRealizedTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { openRepoCell as openProductRepoCell } from "../src/daemon-host/repo-cell-open.ts";
import { openBootstrappedRepoCell as openRepoCell, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { PassThrough } from "node:stream";
import { JsonRpcLineClient } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { decisionSummaryRead } from "./fixtures/decision-summary-read.ts";

describe("json-rpc-repocell-lifecycle.integration.test.ts", () => {
  const DOC_POLICY_ID = "markdown-body-replaceable/v1";
  function assertValidWriteReceipt(value: unknown): void {
    assert.equal(typeof value, "object");
    assert.notEqual(value, null);
    const allowed = new Set([...WRITE_RECEIPT_SCHEMA.required, ...WRITE_RECEIPT_SCHEMA.optional]),
      receipt = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(([key]) => allowed.has(key)),
      );
    assert.deepEqual(validateWriteReceipt(receipt), []);
  }
  async function waitForAcceptedReceipt(
    cell: Awaited<ReturnType<typeof openProductRepoCell>>,
    accepted: { readonly opId: string; readonly acceptance?: { readonly revisionTo?: number } | null },
    binding = repoWriteBinding,
    waitFor: readonly ("accepted_durable" | "projection_visible" | "git_verified" | "worktree_visible")[] = [
      "accepted_durable",
      "projection_visible",
      "git_verified",
      "worktree_visible",
    ],
  ): Promise<Awaited<ReturnType<typeof cell.run>>> {
    const shown = await cell.run({ kind: "receipt-show", opId: accepted.opId, waitFor, timeoutMs: 5_000 }, binding);
    assert.equal(shown.status, "accepted_durable", JSON.stringify(shown));
    assert.equal(shown.acceptance?.revisionTo, accepted.acceptance?.revisionTo);
    return shown;
  }
  const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;
  // The fixture's lifecycle persona writes and closes: closing a task is the maintainer tier's, so it holds both roles.
  const repoWriteBinding = withPolicyGroup(
    withPolicyGroup({ actor, source: "local" as const }, "contributor"),
    "maintainer",
  );
  // prettier-ignore

  test("projection rebuild repairs a repository that has no authored settings document", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-projection-rebuild-bare-")); let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir); provisionPolicyTestRepository("projection-rebuild-bare"); cell = await openProductRepoCell({ repoId: workspaceId("projection-rebuild-bare"), rootDir: canonicalRoot(rootDir), ownerId: "projection-rebuild-bare", authorizationCenter: policyTestCenter });
      const repaired = await cell.run({ kind: "projection-rebuild" }, withPolicyGroup(repoWriteBinding, "admin")) as Record<string, unknown>;
      assert.equal(repaired.outcome, "applied", JSON.stringify(repaired)); assert.equal(repaired.revision, 0); assert.deepEqual(makeTaskEventReader({ repoId: "projection-rebuild-bare", rootDir }).read().events, []);
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("replay receipts retain their SQLite cut while Git identity settles independently", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-replay-current-cut-")); let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try { initRepo(rootDir); cell = await openRepoCell({ repoId: workspaceId("replay-current-cut"), rootDir: canonicalRoot(rootDir), ownerId: "replay-current-cut" }); const binding = repoWriteBinding; const created = await cell.run({ kind: "task-create", taskId: "task_replay_first", title: "First" }, binding); const createdVisible = await waitForAcceptedReceipt(cell, created, binding); assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible)); await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding)); const first = await cell.run({ kind: "task-start", taskId: "task_replay_first", executionId: "execution_replay_first" }, binding) as Record<string, unknown>, second = await cell.run({ kind: "task-create", taskId: "task_replay_second", title: "Second" }, binding) as Record<string, unknown>, replay = await cell.run({ kind: "receipt-show", opId: first.opId }, binding) as Record<string, unknown>; assert.notDeepEqual(first.cut, second.cut); assert.deepEqual(replay.cut, first.cut); assert.equal(replay.status, "accepted_durable"); await cell.close(); cell = await openRepoCell({ repoId: workspaceId("replay-current-cut"), rootDir: canonicalRoot(rootDir), ownerId: "replay-current-cut-reopened" }); const materialized = await waitForAcceptedReceipt(cell, first as { opId: string; acceptance?: { revisionTo?: number } | null }, binding, ["accepted_durable", "projection_visible", "git_verified"]); assert.equal(materialized.git.state, "verified"); assert.deepEqual(materialized.cut, first.cut); }
    finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("task create dry-run validates the exact package without event, revision, commit, or authored writes", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-create-preview-")); let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try { initRepo(rootDir); mkdirSync(path.join(rootDir, "harness/custom"), { recursive: true }); mkdirSync(path.join(rootDir, "harness/templates"), { recursive: true }); writeFileSync(path.join(rootDir, "harness/harness.yaml"), "settings:\n  scaffolds:\n    task: custom/task-scaffold.json\n"); writeFileSync(path.join(rootDir, "harness/templates/notes.md"), "# Notes\n\n## Project Notes\n\nCustom.\n"); writeFileSync(path.join(rootDir, "harness/custom/task-scaffold.json"), `${JSON.stringify({ schema: "task-scaffold/v1", replaceTemplate: [], addDocument: [{ slot: "project.notes", path: "notes.md", template: "templates/notes.md", requiredAnchors: ["## Project Notes"] }] })}\n`); cell = await openRepoCell({ repoId: workspaceId("preview"), rootDir: canonicalRoot(rootDir), ownerId: "preview-daemon" }); const action = { kind: "task-create", taskId: "task-preview", title: "Preview Package" } as const, baselineRevision = makeTaskEventReader({ repoId: "preview", rootDir }).read().revision, before = git(rootDir, "rev-parse", "HEAD"), preview = await cell.run({ ...action, dryRun: true }, repoWriteBinding) as Record<string, unknown>; assert.equal(preview.outcome, "pending"); assert.equal(preview.packagePath, "tasks/task-preview-preview-package"); assert.equal(preview.dryRun, true); assert.equal((preview.generatedPaths as string[]).length, 6); assert.equal((preview.generatedPaths as string[]).includes("tasks/task-preview-preview-package/notes.md"), true); assert.equal(makeTaskEventReader({ repoId: "preview", rootDir }).read().revision, baselineRevision); assert.equal(git(rootDir, "rev-parse", "HEAD"), before); assert.equal(existsSync(path.join(rootDir, "harness/tasks/task-preview-preview-package")), false);
      const created = await cell.run(action, repoWriteBinding) as Record<string, unknown>; assert.equal(created.packagePath, preview.packagePath); assert.equal(created.presetDigest, preview.presetDigest); assert.equal(created.scaffoldDigest, preview.scaffoldDigest); assert.equal(typeof created.cut, "object"); assert.equal((created.guidance as { kind: string }[]).some(({ kind }) => kind === "task-create-start"), true); const settled = await waitForAcceptedReceipt(cell, created as { opId: string; acceptance?: { revisionTo?: number } | null }, repoWriteBinding); assert.deepEqual(settled.wait, { state: "satisfied", unsatisfied: [] }); assert.equal(settled.worktree.state, "verified"); assert.equal(execFileSync("git", ["show", "HEAD:harness/tasks/task-preview-preview-package/notes.md"], { cwd: rootDir, encoding: "utf8" }), "# Notes\n\n## Project Notes\n\nCustom.\n"); assert.equal(readFileSync(path.join(rootDir, "harness/custom/task-scaffold.json"), "utf8").includes('"project.notes"'), true); assert.equal(makeTaskEventReader({ repoId: "preview", rootDir }).read().revision, baselineRevision + 1); const duplicate = await cell.run({ ...action, title: "Different title" }, repoWriteBinding); assert.equal(duplicate.outcome, "op_rejected"); assert.equal(duplicate.code, "task_exists"); assert.equal(makeTaskEventReader({ repoId: "preview", rootDir }).read().revision, baselineRevision + 1); const shown = await cell.run({ kind: "task-show", taskId: "task-preview" }, repoWriteBinding); const evidence = JSON.parse(String(shown.evidence)) as { packagePath: string; task: { title: string } }; assert.equal(evidence.packagePath, preview.packagePath); assert.equal(evidence.task.title, "Preview Package");
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("RepoCell completion preserves the frozen snapshot until explicit preset upgrade", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-upgrade-cell-")), source = path.join(rootDir, "source/upgrade-task"), taskId = "task-upgrade-cell", binding = repoWriteBinding; let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const packageBody = (version: string) => JSON.stringify({ schema: "preset-manifest/v3", id: "upgrade-task", title: "Upgrade Task", vertical: "software/coding", version, kind: "template-content", outputShape: "repository-diff", kernelVersionRange: { min: "1.0.0", maxExclusive: "2.0.0" }, capabilityImports: [], profiles: [{ id: "baseline", title: "Baseline", completionGates: ["code-doc-reconciliation"], templateSelections: [] }], defaultProfile: "baseline" });
    try {
      initRepo(rootDir); mkdirSync(source, { recursive: true }); writeFileSync(path.join(source, "preset.json"), packageBody("3.1.0")); writeFileSync(path.join(source, "PRESET.md"), "---\nschema: preset-document/v1\ndescription: Upgrade fixture.\nwhenToUse: Test upgrade.\n---\n# Upgrade\n"); cell = await openRepoCell({ repoId: workspaceId("preset-upgrade-cell"), rootDir: canonicalRoot(rootDir), ownerId: "preset-upgrade-daemon" }); const installed = await cell.run({ kind: "preset-install", packageSource: "source/upgrade-task" }, binding); assert.equal(installed.outcome, "applied"); assert.equal(installed.acceptance, null); const created = await cell.run({ kind: "task-create", taskId, title: "Upgrade Cell", presetId: "upgrade-task" }, binding) as Record<string, unknown>, previousDigest = String(created.presetDigest); const createdVisible = await waitForAcceptedReceipt(cell, created as { opId: string; acceptance?: { revisionTo?: number } | null }, binding); assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible)); writeFileSync(path.join(source, "preset.json"), packageBody("3.2.0")); const reinstalled = await cell.run({ kind: "preset-install", packageSource: "source/upgrade-task" }, binding); assert.equal(reinstalled.outcome, "applied"); assert.equal(reinstalled.acceptance, null);
      const blocked = await cell.run({ kind: "task-complete", taskId, executionId: "execution-missing" }, binding);
      // dec_4190D5EA63D9DD208CE946F133 freezes the contract; drift changes only on explicit upgrade.
      assert.equal(blocked.code, "plan_placeholder", JSON.stringify(blocked));
      assert.equal(makeTaskEventReader({ repoId: "preset-upgrade-cell", rootDir }).read().events.filter((event) => event.type === "preset_snapshot_upgraded").length, 0);
      assert.equal((await cell.run({ kind: "preset-upgrade", taskId }, binding)).outcome, "applied");
      const upgrades = makeTaskEventReader({ repoId: "preset-upgrade-cell", rootDir }).read().events.filter((event) => event.type === "preset_snapshot_upgraded"); assert.equal(upgrades.length, 1, JSON.stringify(upgrades)); assert.equal(upgrades[0]?.schema, "preset-snapshot-upgrade-event/v1"); assert.equal(upgrades[0]?.payload.previousDigest, previousDigest);
      const redundant = await cell.run({ kind: "preset-upgrade", taskId }, binding); assert.equal(redundant.code, "snapshot_current", JSON.stringify(redundant)); assert.equal((await cell.run({ kind: "task-complete", taskId, executionId: "execution-missing" }, binding)).code, "plan_placeholder");
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("RepoCell completion recognizes the frozen snapshot of a docs task", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-docs-snapshot-cell-")), taskId = "task-docs-snapshot"; let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir); cell = await openRepoCell({ repoId: workspaceId("docs-snapshot"), rootDir: canonicalRoot(rootDir), ownerId: "docs-snapshot" });
      const created = await cell.run({ kind: "task-create", taskId, title: "Docs snapshot", workKind: "docs" }, repoWriteBinding); assert.equal(created.outcome, "applied");
      const blocked = await cell.run({ kind: "task-complete", taskId, executionId: "execution-missing" }, repoWriteBinding); assert.notEqual(blocked.code, "preset_snapshot_mismatch", String(blocked.code));
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("RepoCell serializes identical lifecycle intents into one accepted SQLite outcome", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-repo-cell-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({ repoId: workspaceId("alpha"), rootDir: canonicalRoot(rootDir), ownerId: "daemon-test" });
      const baselineRevision = makeTaskEventReader({ repoId: "alpha", rootDir }).read().revision;
      const action = { kind: "task-create", taskId: "task-alpha", title: "Alpha task" } as const;

      const [left, right] = await Promise.all([
        cell.run(action, repoWriteBinding),
        cell.run(action, repoWriteBinding)
      ]);

      assert.deepEqual([left.outcome, right.outcome], ["applied", "applied"], JSON.stringify([left, right]));
      assert.equal(left.opId, right.opId);
      assert.equal(left.revision, baselineRevision + 1);
      assert.deepEqual(left.cut, right.cut);
      assert.equal(left.status, "accepted_durable");
      assert.equal(right.status, "accepted_durable");
      assertValidWriteReceipt(left);
      assertValidWriteReceipt(right);
      const reader = makeTaskEventReader({ repoId: "alpha", rootDir });
      assert.equal(reader.read().events.filter((event) => event.opId === left.opId).length, 1);
      assert.equal(reader.readCommandOutcome(left.opId)?.status, "accepted_durable");
      await reader.drain();
      const shown = await cell.run({ kind: "task-show", verb: "show", taskId: "task-alpha" }, repoWriteBinding);
      assert.equal(shown.outcome, "applied");
      assert.match(String(shown.evidence), /Alpha task/u);
      const settled = await cell.run({ kind: "receipt-show", opId: left.opId,
        waitFor: ["accepted_durable", "projection_visible", "git_verified"], timeoutMs: 5_000 }, repoWriteBinding);
      assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
      await cell.close(); cell = undefined;
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
  // prettier-ignore

  test("GUI and CLI submit derive the same canonical event from closeout", async (t) => {
    const roots = ["packet", "structured"].map((name) => mkdtempSync(path.join(tmpdir(), `ha-submit-ab-${name}-`)));
    t.after(() => {
      for (const root of roots) removeTempRepository(root);
    });
    const cells: Awaited<ReturnType<typeof openRepoCell>>[] = [];
    const now = () => "2026-08-14T01:02:03.000Z", taskId = "task-submit-ab", executionId = "execution-submit-ab", binding = repoWriteBinding;
    try {
      roots.forEach(initDeterministicRepo);
      for (const [index, rootDir] of roots.entries()) cells.push(await openRepoCell({ repoId: workspaceId("submit-ab"), rootDir: canonicalRoot(rootDir), ownerId: `submit-ab-${index}`, now }));
      for (const [index, cell] of cells.entries()) { const created = await cell.run({ kind: "task-create", taskId, title: "Submit A B", riskTier: "medium" }, binding); assert.equal(created.outcome, "applied"); const visible = await waitForAcceptedReceipt(cell, created, binding); assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible)); await realizeTaskPlanFixture(roots[index]!, String((created as Record<string, unknown>).packagePath), (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding)); assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied"); }
      for (const [index, rootDir] of roots.entries()) {
        const commitSha = await writeCloseout(
          () => cells[index]!.settlePendingMaterialization("closeout git commit"),
          rootDir,
          path.join(rootDir, ".worktrees", taskId),
          "tasks/task-submit-ab-submit-a-b",
          "Typed GUI submit is equivalent.",
        );
        const closeoutPath = path.join(
          rootDir,
          ".worktrees",
          taskId,
          "harness",
          "tasks/task-submit-ab-submit-a-b",
          "closeout.md",
        );
        // A/B inputs must be identical even when the fixture repositories have different Git cuts.
        writeFileSync(closeoutPath, readFileSync(closeoutPath, "utf8").replace(commitSha, "<repo-cut>"));
      }
      assert.equal((await cells[0]!.run({ kind: "task-submit", taskId, executionId }, binding)).outcome, "applied");
      const server = createJsonRpcProtocolServer({ host: { remoteProxy: { route: () => false }, run: async (_repoId: string, action: Record<string, unknown>) => cells[1]!.run(action as { readonly kind: string }, binding) } as never, build: { commit: null }, authContext: {} as never, emit: async () => undefined }); await server.handle({ jsonrpc: "2.0", id: 1, method: "protocol.hello", params: { protocolVersion: currentDaemonProtocolVersion } }); const response = await server.handle({ jsonrpc: "2.0", id: 2, method: "repo.task.submit", params: { repo: { repoId: "submit-ab" }, payload: { taskId, executionId } } }); assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response)); assert.equal((response as { result: { outcome: string } }).result.outcome, "applied", JSON.stringify(response)); server.close();
      const events = roots.map((rootDir) => makeTaskEventReader({ repoId: "submit-ab", rootDir }).read().events.find((event) => event.type === "execution_submitted"));
      assert.ok(events[0]?.schema === "task-event/v1" && events[0].type === "execution_submitted");
      assert.ok(events[1]?.schema === "task-event/v1" && events[1].type === "execution_submitted");
      const cliSubmission = events[0].payload.execution.submission, guiSubmission = events[1].payload.execution.submission;
      assert.ok(cliSubmission && guiSubmission);
      assert.ok(cliSubmission.riskTierAssessment, "CLI submission freezes its assessed risk tier");
      assert.ok(guiSubmission.riskTierAssessment, "GUI submission freezes its assessed risk tier");
      const normalizeSubmission = (submission: NonNullable<typeof cliSubmission>) => {
        const { productionDelta, riskTierAssessment, ...rest } = submission;
        return {
          ...rest,
          commitSha: "<repo-cut>",
          productionDelta: productionDelta ? { ...productionDelta, baseSha: "<repo-base>" } : productionDelta,
          riskTierAssessment: riskTierAssessment
            ? { ...riskTierAssessment, deliveryBaseSha: "<repo-cut>", deliveryHeadSha: "<repo-cut>" }
            : riskTierAssessment,
        };
      };
      assert.deepEqual(
        {
          taskId: events[1].taskId,
          actor: events[1].actor,
          source: events[1].source,
          submission: normalizeSubmission(guiSubmission),
        },
        {
          taskId: events[0].taskId,
          actor: events[0].actor,
          source: events[0].source,
          submission: normalizeSubmission(cliSubmission),
        },
      );
      const projected = await cells[1]!.read("repo.tasks.list"), row = projected.rows[0]!;
      assert.deepEqual(row.snapshotAvailability, { consents: "known", gateWitnesses: "known" });
      assert.deepEqual({ parentTaskId: row.placement.parentTaskId, origin: row.placement.origin, packageDisposition: row.placement.packageDisposition }, { parentTaskId: null, origin: "native", packageDisposition: "active" });
      assert.equal(row.placement.provenance.length > 0, true);
      assert.equal(row.executionEvidence[0]!.executionId, executionId);
      assert.deepEqual(guiSubmission.artifacts?.map((artifact) => artifact.path), ["tasks/task-submit-ab-submit-a-b/artifacts/explainer.html"]);
      assert.deepEqual(row.executionEvidence[0]!.outputs.map((output) => output.locator), guiSubmission.outputs);
      assert.deepEqual(validateDaemonTaskSnapshotList(projected), []);
    } finally { await Promise.all(cells.map((cell) => cell.close())); roots.forEach((root) => removeTempRepository(root)); }
  });
  // prettier-ignore

  test("lifecycle commands publish typed events, machine files, rebuildable L2, and complete receipts in one cut", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lifecycle-files-")); let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const taskId = "task-life", executionId = "execution-life", packagePath = "tasks/task-life-lifecycle-files", binding = repoWriteBinding;
    try {
      initRepo(rootDir); cell = await openRepoCell({ repoId: workspaceId("lifecycle-files"), rootDir: canonicalRoot(rootDir), ownerId: "lifecycle-daemon" });
      const created = await cell.run({ kind: "task-create", taskId, title: "Lifecycle files", riskTier: "high" }, binding); assert.equal(created.outcome, "applied"); const createdVisible = await waitForAcceptedReceipt(cell, created, binding); assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible)); await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding));
      const assertCut = async (receipt: Record<string, unknown>, type: string, paths: readonly string[]) => { assert.equal(receipt.outcome, "applied", JSON.stringify(receipt)); assert.equal(receipt.status, "accepted_durable"); assert.equal(receipt.taskId, taskId); assert.equal(receipt.executionId, executionId); assert.deepEqual(receipt.changedPaths, paths.map((target) => `harness/${target}`)); assert.equal(typeof receipt.cut, "object"); assert.equal(typeof receipt.transition, "object"); assert.equal(Array.isArray(receipt.next), true); const event = makeTaskEventReader({ repoId: "lifecycle-files", rootDir }).readEvent(String(receipt.opId)); assert.equal(event?.type, type); if (event?.schema !== "task-event/v1") throw new Error("lifecycle receipt requires a TaskEvent"); assert.deepEqual(event.payload.documentClaims?.map((claim) => claim.path), paths); const visible = await waitForAcceptedReceipt(cell!, receipt as { opId: string; acceptance?: { revisionTo?: number } | null }, binding); assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible)); for (const target of paths) assert.equal(existsSync(path.join(rootDir, "harness", target)), true, target); };
      const indexPath = `${packagePath}/INDEX.md`, executionPath = `${packagePath}/executions/${executionId}.md`, reviewPath = `${packagePath}/reviews/review-life.md`;
      const started = await cell.run({ kind: "task-start", taskId, executionId }, binding) as unknown as Record<string, unknown>; await assertCut(started, "execution_started", [indexPath, executionPath]); assert.match(readFileSync(path.join(rootDir, "harness", executionPath), "utf8"), /State: active/u);
      assert.equal((started.authorizationDecision as Record<string, unknown>).policyRef, "keycloak-policy@1");
      assert.equal((started.authorizationDecision as Record<string, unknown>).outcome, "allowed");
      const beforeInvalidSubmit = makeTaskEventReader({ repoId: "lifecycle-files", rootDir }).readHead()?.revision;
      // dec_E369B8616F50A6208B293997E7 CH2: missing sections are a prose choice, so the rejection
      // fixture is a body with no authored prose at all — it derives no completion claim.
      writeFileSync(path.join(rootDir, "harness", packagePath, "closeout.md"), "# Closeout\n\n## Summary\n\n## Verification\n");
      const invalidSubmit = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
      assert.equal(invalidSubmit.outcome, "op_rejected");
      assert.equal(makeTaskEventReader({ repoId: "lifecycle-files", rootDir }).readHead()?.revision, Number(beforeInvalidSubmit) + 1);
      assert.equal(makeTaskEventReader({ repoId: "lifecycle-files", rootDir }).read().events.some((event) => event.type === "execution_submitted"), false);
      await writeCloseout(
        () => cell!.settlePendingMaterialization("closeout git commit"),
        rootDir,
        path.join(rootDir, ".worktrees", taskId),
        packagePath,
        "Lifecycle output is ready.",
      );
      const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding) as unknown as Record<string, unknown>; await assertCut(submitted, "execution_submitted", [indexPath, executionPath]); assert.deepEqual(submitted.transition, { from: "active/implementation", to: "in_review/review" }); assert.match(readFileSync(path.join(rootDir, "harness", executionPath), "utf8"), /State: submitted[\s\S]*Lifecycle output is ready/u);

      writeFileSync(path.join(rootDir, "review.json"), JSON.stringify({ verdict: "approved", reason: "Independent review passed.", evidenceChecked: ["tests"], findings: [], resolutions: [] })); const reviewBinding = withPolicyGroup({ actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "arbiter" } }, source: "local" as const }, "maintainer");
      const reviewReportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports"); mkdirSync(reviewReportDir, { recursive: true }); writeFileSync(path.join(reviewReportDir, "life.md"), "# Review life\n\nPhysical review findings.\n");
      const reviewed = await cell.run({ kind: "task-review-execution", taskId, executionId, reviewId: "review-life", fromFile: "review.json" }, reviewBinding) as unknown as Record<string, unknown>; await assertCut(reviewed, "review_recorded", [indexPath, executionPath, reviewPath]); assert.equal(reviewed.reviewId, "review-life"); assert.match(readFileSync(path.join(rootDir, "harness", reviewPath), "utf8"), /Verdict: approved[\s\S]*Consent: pending/u);
      assert.equal((reviewed.authorizationDecision as Record<string, unknown>).policyRef, "keycloak-policy@1");
      assert.equal((reviewed.authorizationDecision as Record<string, unknown>).outcome, "allowed");
      const reviewEvent = makeTaskEventReader({ repoId: "lifecycle-files", rootDir }).readEvent(String(reviewed.opId)); if (reviewEvent?.type !== "review_recorded") throw new Error("review event missing"); assert.equal(reviewed.reviewDigest, reviewDigest(reviewEvent.payload.review)); assert.equal(reviewed.contentDigest, reviewEvent.payload.review.contentDigest);
      const consented = await cell.run({ kind: "task-review-consent", taskId, executionId, reviewId: "review-life" }, binding) as unknown as Record<string, unknown>; await assertCut(consented, "review_consent_recorded", [indexPath, executionPath, reviewPath]); assert.match(readFileSync(path.join(rootDir, "harness", reviewPath), "utf8"), /Consent: consent-[0-9a-f]+[\s\S]*Consent actor: person-owner/u);
      assert.equal((consented.authorizationDecision as Record<string, unknown>).policyRef, "keycloak-policy@1");
      assert.equal((consented.authorizationDecision as Record<string, unknown>).outcome, "allowed");
      const lookedUp = await cell.run({ kind: "receipt-show", opId: consented.opId }, binding) as unknown as Record<string, unknown>; assert.deepEqual({ taskId: lookedUp.taskId, executionId: lookedUp.executionId, transition: lookedUp.transition, changedPaths: lookedUp.changedPaths }, { taskId, executionId, transition: consented.transition, changedPaths: consented.changedPaths });
      await cell.close(); cell = undefined; const store = makeTaskEventReader({ repoId: "lifecycle-files", rootDir });
      const projection = makeTaskProjection({ rootDir, eventStore: store }); projection.close(); rmSync(projection.path, { force: true }); assert.equal(projection.rebuild().watermark, store.read().revision); for (const target of [indexPath, executionPath, reviewPath]) assert.equal(projection.readDocument(target).document?.body, readFileSync(path.join(rootDir, "harness", target), "utf8")); projection.close(); await store.drain();
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("a task completes without any code/doc step, and the retired commands are unsupported", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-code-doc-retired-")),
      taskId = "task-code-doc-retired",
      executionId = "execution-code-doc-retired",
      repoId = workspaceId("code-doc-retired");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "code-doc-retired" });
      // prepareReadyCompletion walks start → submit → forward → review → consent → merged with no
      // code/doc reconcile anywhere; completion succeeding here is the behavioural proof.
      await prepareReadyCompletion(cell, rootDir, repoId, taskId, executionId, "Retired Ledger");
      const before = makeTaskEventReader({ repoId, rootDir }).read().revision;
      // The retired Action descriptors are gone, so both commands die at the command-descriptor
      // boundary before any proof or event work.
      await assert.rejects(
        cell.run({ kind: "task-code-doc-reconcile", taskId, paths: ["README.md"] }, repoWriteBinding),
        (error: unknown) => (error as { readonly code?: string }).code === "unsupported_command",
      );
      await assert.rejects(
        cell.run(
          { kind: "task-code-doc-repoint", taskId, record: "code-doc-any", paths: ["README.md"], reason: "retired" },
          repoWriteBinding,
        ),
        (error: unknown) => (error as { readonly code?: string }).code === "unsupported_command",
      );
      assert.equal(makeTaskEventReader({ repoId, rootDir }).read().revision, before, "refused commands write nothing");
      const completed = await cell.run({ kind: "task-complete", taskId, executionId }, repoWriteBinding);
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      const projection = await cell.read("repo.tasks.list"),
        row = projection.rows.find((value) => value.taskId === taskId);
      assert.ok(row, JSON.stringify(projection));
      assert.deepEqual(validateDaemonTaskSnapshotList(projection), []);
      assert.equal(
        row.closeoutAssessment.gates.some((gate) => gate.gateId === "code-doc-reconciliation"),
        false,
        "the retired gate is not part of a newly frozen contract",
      );
      assert.equal(row.snapshot.codeDocWitnesses, undefined);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
  // prettier-ignore

  test("RepoCell doc mapping enforces strict dual CAS, holder receipts, deletion rejection, and worktree preservation", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-cell-")); let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try { initRepo(rootDir); cell = await openRepoCell({ repoId: workspaceId("docs"), rootDir: canonicalRoot(rootDir), ownerId: "doc-daemon" });
      const binding = repoWriteBinding, created = await cell.run({ kind: "task-create", taskId: "task-doc", title: "Docs" }, binding); assert.equal(created.outcome, "applied"); const createdVisible = await waitForAcceptedReceipt(cell, created, binding); assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible)); await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding));
      assert.equal((await cell.run({ kind: "task-start", taskId: "task-doc", executionId: "execution-doc" }, repoWriteBinding)).outcome, "applied");
      const claims = path.join(rootDir, ".harness/doc-sync-claims"), authored = path.join(rootDir, "harness/context/notes.md"); mkdirSync(claims, { recursive: true }); mkdirSync(path.dirname(authored), { recursive: true });
      let body = "# Notes\nA\n"; writeFileSync(authored, body);
      const statusBefore = await cell.run({ kind: "doc-status", paths: ["context/notes.md"] }, repoWriteBinding); assert.equal(statusBefore.outcome, "applied"); assert.equal(statusBefore.proof?.worktreeVisible, false);
      const action = { kind: "doc-submit", executionId: "execution-doc", paths: ["context/notes.md"] } as const;
      const before = { revision: makeTaskEventReader({ repoId: "docs", rootDir }).read().revision, bytes: readFileSync(authored).toString("hex") }, applied = await cell.run(action, repoWriteBinding);
      assert.equal(applied.outcome, "applied", JSON.stringify(applied)); assert.equal(applied.detail?.kind, "doc_sync"); assert.equal(applied.status, "accepted_durable"); assert.ok(applied.cut); assert.equal(readFileSync(authored).toString("hex"), before.bytes); assertValidWriteReceipt(applied);
      const shown = await cell.run({ kind: "receipt-show", opId: applied.opId, waitFor: ["git_verified", "worktree_visible"], timeoutMs: 5_000 }, repoWriteBinding); assert.equal(shown.outcome, "applied"); assert.equal(shown.detail?.kind, "doc_sync"); assert.equal(shown.wait?.state, "satisfied", JSON.stringify(shown));
      const retried = await cell.run(action, repoWriteBinding); assert.equal(retried.outcome, "no_changes"); assert.equal(retried.code, "no_changes"); assert.match(retried.opId, /^noop:/u); assert.equal(makeTaskEventReader({ repoId: "docs", rootDir }).read().revision, before.revision + 1);
      const next = `${body}B\n`; writeFileSync(authored, next);
      const updated = await cell.run(action, repoWriteBinding); assert.equal(updated.outcome, "applied", JSON.stringify(updated)); body = next;
      rmSync(authored); const deletion = await cell.run(action, repoWriteBinding); assert.equal(deletion.code, "deletion_forbidden"); writeFileSync(authored, body);
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("doc ingress rejects symbolic links in claim and authored path chains", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-claim-link-")); let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try { initRepo(rootDir); cell = await openRepoCell({ repoId: workspaceId("claim-link"), rootDir: canonicalRoot(rootDir), ownerId: "doc-daemon" }); const source = { kind: "node", nodeId: "node" } as const, sourceBinding = withPolicyGroup({ actor, source }, "contributor");
      const created = await cell.run({ kind: "task-create", taskId: "task-doc", title: "Docs" }, repoWriteBinding); const createdVisible = await waitForAcceptedReceipt(cell, created, repoWriteBinding); assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible)); await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, repoWriteBinding)); await cell.run({ kind: "task-start", taskId: "task-doc", executionId: "execution-doc" }, sourceBinding);
      const body = "# Outside\n", hash = createHash("sha256").update(body).digest("hex"), claims = path.join(rootDir, ".harness/doc-sync-claims"); mkdirSync(claims, { recursive: true }); writeFileSync(path.join(rootDir, "outside.md"), body); symlinkSync("../../outside.md", path.join(claims, "linked"));
      const binding = { ...sourceBinding }, base = makeTaskEventReader({ repoId: "claim-link", rootDir }).currentCut(), beforeRevision = makeTaskEventReader({ repoId: "claim-link", rootDir }).read().revision, result = await cell.run({ kind: "doc-submit", executionId: "execution-doc", baseLedgerSha: base, changes: [{ path: "context/link.md", baseBlobSha256: null, policyId: DOC_POLICY_ID, candidate: { ref: "doc-sync-claims/linked", sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" } }] }, binding);
      assert.equal(result.code, "content_claim_mismatch"); assert.equal(makeTaskEventReader({ repoId: "claim-link", rootDir }).read().revision, beforeRevision);
      writeFileSync(path.join(claims, "plain"), body); mkdirSync(path.join(rootDir, "harness/context"), { recursive: true }); symlinkSync("../../outside.md", path.join(rootDir, "harness/context/link.md"));
      const authoredLink = await cell.run({ kind: "doc-submit", executionId: "execution-doc", baseLedgerSha: base, changes: [{ path: "context/link.md", baseBlobSha256: null, policyId: DOC_POLICY_ID, candidate: { ref: "doc-sync-claims/plain", sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" } }] }, binding);
      assert.equal(authoredLink.code, "invalid_command"); assert.equal(makeTaskEventReader({ repoId: "claim-link", rootDir }).read().revision, beforeRevision);
    } finally { await cell?.close(); removeTempRepository(rootDir); }
  });
  // prettier-ignore

  test("bootstrap concurrent writer admission commits one complete workspace", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-bootstrap-writer-")), rootDir = path.join(parent, "repo");
    const auth = { transportKind: "unix-socket", unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0,
      source: "unix-socket-filesystem-owner-boundary" } } as const;
    for (const daemonId of ["one", "two"]) signInPolicyTestUser(path.join(parent, daemonId), "owner", ["fresh"], "admin");
    const hosts = await Promise.all(["one", "two"].map((daemonId) => openDaemonHost({ daemonId, userRoot: path.join(parent, daemonId) })));
    try { const results = await Promise.allSettled(hosts.map((host) => host.bootstrap({ rootDir, repoId: "fresh", personId: "owner", displayName: "Owner" }, auth)));
      assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1); assert.equal(results.filter(({ status }) => status === "rejected").length, 1);
      // dec_4C06F7F902E91C4210020A9E75/CH2 retires the builtin CI observer schedule.
      assert.deepEqual(makeTaskEventReader({rootDir, repoId: "fresh"}).read().events.map((event) => event.type), ["settings_changed", "vertical_declared", "documents_written", "schedule_created", "schedule_created"]); assert.equal(git(rootDir, "check-ignore", "harness"), "harness"); assert.equal(git(rootDir, "check-ignore", ".harness"), ".harness"); }
    finally { await Promise.all(hosts.map((host) => host.close())); removeTempRepository(parent); }
  });
  // prettier-ignore

  test("bootstrap binds the ledger repository branch independently of the project branch", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-bootstrap-branch-")), rootDir = path.join(parent, "repo"), userRoot = path.join(parent, "user");
    const auth = { transportKind: "unix-socket", unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0,
      source: "unix-socket-filesystem-owner-boundary" } } as const;
    mkdirSync(rootDir, { recursive: true }); initRepo(rootDir); git(rootDir, "branch", "feature"); git(rootDir, "checkout", "--quiet", "feature");
    git(rootDir, "update-ref", "refs/remotes/origin/main", "refs/heads/main"); git(rootDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    signInPolicyTestUser(userRoot, "owner", ["branch-bound"], "admin");
    let host = await openDaemonHost({ daemonId: "bootstrap-one", userRoot });
    try {
      const initialized = await host.bootstrap({ rootDir, repoId: "branch-bound", personId: "owner", displayName: "Owner" }, auth); assert.equal(initialized.outcome, "applied", JSON.stringify(initialized));
      const ledgerRoot = path.join(rootDir, "harness"), registered = readDaemonRegistry({ userRoot }).repos.find((repo) => repo.repoId === "branch-bound"), ledgerBranch = git(ledgerRoot, "branch", "--show-current"); assert.equal(registered?.authoredBranch, ledgerBranch);
      assert.equal(git(ledgerRoot, "symbolic-ref", "HEAD"), `refs/heads/${ledgerBranch}`); assert.equal(git(rootDir, "branch", "--show-current"), "feature");
      await host.close(); host = await openDaemonHost({ daemonId: "bootstrap-two", userRoot }); await host.attachmentsSettled();
      const afterRestart = await host.run("branch-bound", { kind: "task-create", taskId: "task-after-restart", title: "After restart" }, auth); assert.equal(afterRestart.outcome, "applied", JSON.stringify(afterRestart)); const settled = await host.run("branch-bound", { kind: "receipt-show", opId: afterRestart.opId, waitFor: ["accepted_durable", "projection_visible", "git_verified"], timeoutMs: 5_000 }, auth); assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
      assert.equal(git(ledgerRoot, "symbolic-ref", "HEAD"), `refs/heads/${ledgerBranch}`); assert.equal(git(rootDir, "branch", "--show-current"), "feature");
    } finally { await host.close(); removeTempRepository(parent); }
  });
  // prettier-ignore

  test("bootstrap validates local identity before repository initialization", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-bootstrap-identity-")), rootDir = path.join(parent, "repo"), userRoot = path.join(parent, "user"), host = await openDaemonHost({ daemonId: "bootstrap-identity", userRoot });
    const auth = { transportKind: "unix-socket", unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0,
      source: "unix-socket-filesystem-owner-boundary" } } as const;
    try { await assert.rejects(host.bootstrap({ rootDir, repoId: "identity", personId: "owner", displayName: "Owner" }, auth), hasCode("access_person_unknown")); assert.equal(existsSync(path.join(rootDir, ".git")), false);
      // Without the local socket owner boundary, bootstrap refuses before any repository write.
      await assert.rejects(host.bootstrap({ rootDir, repoId: "identity", personId: "owner", displayName: "Owner" }, { transportKind: "unix-socket" }), hasCode("bootstrap_identity_unavailable")); assert.equal(existsSync(path.join(rootDir, ".git")), false); }
    finally { await host.close(); removeTempRepository(parent); }
  });
  // prettier-ignore

  test("unrelated workspace lock collision does not block either workspace", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-lock-collision-")), owners = new Map<number, string>(); let roots: string[] | undefined;
    for (let index = 0; index < 1_000 && !roots; index += 1) { const root = path.join(parent, `repo-${index}`), port = 40_000 + Number.parseInt(createHash("sha256").update(root).digest("hex").slice(0, 4), 16) % 20_000;
      const prior = owners.get(port); if (prior) roots = [prior, root]; else owners.set(port, root); }
    assert.ok(roots, "fixture must find roots that collide under the retired 16-bit TCP-port lock");
    roots.forEach((root) => { mkdirSync(root); initRepo(root); }); const cells = await Promise.all(roots.map((rootDir, index) => openRepoCell({ repoId: workspaceId(`repo-${index}`),
      rootDir: canonicalRoot(rootDir), ownerId: `daemon-${index}` })));
    try { assert.deepEqual(cells.map((cell) => cell.status().state), ["attached", "attached"]); }
    finally { await Promise.all(cells.map((cell) => cell.close())); removeTempRepository(parent); }
  });
  async function writeCloseout(
    drain: () => Promise<unknown>,
    rootDir: string,
    deliveryRoot: string,
    packagePath: string,
    summary: string,
    verification = "Verified.",
  ): Promise<string> {
    // The cell publishes ledger cuts to the same repo Git; drain its writer queue before this fixture
    // commit, or the two HEAD writers race and git dies with `cannot lock ref 'HEAD'`.
    await drain();
    writeFileSync(path.join(deliveryRoot, "README.md"), "# Verified delivery\n");
    git(deliveryRoot, "add", "README.md");
    execFileSync("git", ["-C", deliveryRoot, "commit", "--quiet", "-m", "test: verified delivery"], {
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-08-14T00:01:00Z", GIT_COMMITTER_DATE: "2026-08-14T00:01:00Z" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const commitSha = git(deliveryRoot, "rev-parse", "HEAD");
    const closeoutPath = path.join(deliveryRoot, "harness", packagePath, "closeout.md");
    mkdirSync(path.dirname(closeoutPath), { recursive: true });
    writeFileSync(
      closeoutPath,
      `# Closeout\n\n## Summary\n\n${summary} Commit ${commitSha}.\n\n## Verification\n\n${verification}\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNot applicable to this fixture.\n`,
    );
    return commitSha;
  }
  function initRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet", "-b", "main");
    git(rootDir, "config", "user.name", "RepoCell Test");
    git(rootDir, "config", "user.email", "repo-cell@example.invalid");
    git(rootDir, "config", "gc.auto", "0");
    git(rootDir, "config", "maintenance.auto", "false");
    writeFileSync(path.join(rootDir, "README.md"), "# Fixture\n");
    git(rootDir, "add", "README.md");
    git(rootDir, "commit", "--quiet", "-m", "fixture base");
  }
  function initDeterministicRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "RepoCell Test");
    git(rootDir, "config", "user.email", "repo-cell@example.invalid");
    git(rootDir, "config", "gc.auto", "0");
    git(rootDir, "config", "maintenance.auto", "false");
    execFileSync("git", ["-C", rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base"], {
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-08-14T00:00:00Z", GIT_COMMITTER_DATE: "2026-08-14T00:00:00Z" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  async function prepareReadyCompletion(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    rootDir: string,
    repoId: string,
    taskId: string,
    executionId: string,
    title: string,
  ): Promise<void> {
    const binding = repoWriteBinding;
    const created = await cell.run({ kind: "task-create", taskId, title }, binding);
    const createdVisible = await waitForAcceptedReceipt(cell, created, binding);
    assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible));
    await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    const started = await cell.run({ kind: "task-start", taskId, executionId }, binding);
    assert.equal((await waitForAcceptedReceipt(cell, started, binding)).wait?.state, "satisfied");
    const fact = await cell.run(
      {
        kind: "fact-record",
        taskId,
        statement: "Completion has a canonical task-owned observation.",
        evidenceSource: "test:completion",
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: [],
      },
      binding,
    );
    assert.equal((await waitForAcceptedReceipt(cell, fact, binding)).wait?.state, "satisfied");
    const packagePath = `tasks/${taskId}-${title
      .toLocaleLowerCase("en-US")
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "")}`;
    const commitSha = await writeCloseout(
      () => cell.settlePendingMaterialization("closeout git commit"),
      rootDir,
      path.join(rootDir, ".worktrees", taskId),
      packagePath,
      "Ready.",
    );
    const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    assert.equal((await waitForAcceptedReceipt(cell, submitted, binding)).wait?.state, "satisfied");

    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Approved.",
        evidenceChecked: ["verified"],
        findings: [],
        resolutions: [],
      }),
    );
    const readyReportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports");
    mkdirSync(readyReportDir, { recursive: true });
    writeFileSync(path.join(readyReportDir, "ready.md"), "# Review ready\n\nPhysical review findings.\n");
    const reviewed = await cell.run(
      { kind: "task-review-execution", taskId, executionId, reviewId: "review-ready", fromFile: "review.json" },
      withPolicyGroup(
        {
          actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent", id: "arbiter" } },
          source: "local",
        },
        "maintainer",
      ),
    );
    assert.equal((await waitForAcceptedReceipt(cell, reviewed, binding)).wait?.state, "satisfied");
    const consented = await cell.run(
      { kind: "task-review-consent", taskId, executionId, reviewId: "review-ready" },
      binding,
    );
    assert.equal((await waitForAcceptedReceipt(cell, consented, binding)).wait?.state, "satisfied");
    await markMerged(cell, rootDir, repoId, taskId, executionId, commitSha, binding);
  }
  async function markMerged(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    rootDir: string,
    repoId: string,
    taskId: string,
    executionId: string,
    commitSha: string,
    binding = repoWriteBinding,
  ): Promise<void> {
    const submitted = makeTaskEventReader({ repoId, rootDir })
      .read()
      .events.find(
        (event) => event.type === "execution_submitted" && event.payload.execution.executionId === executionId,
      );
    assert.ok(submitted && submitted.type === "execution_submitted");
    assert.equal(submitted.payload.execution.submission?.commitSha, commitSha);
    git(rootDir, "update-ref", "refs/remotes/origin/main", commitSha);
    const annotated = await cell.run(
      { kind: "task-annotate", taskId, executionId, note: `merge_commit_sha:${commitSha}` },
      binding,
    );
    assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  function hasCode(expected: string): (error: unknown) => boolean {
    return (error) => typeof error === "object" && error !== null && "code" in error && error.code === expected;
  }
});

// Consolidated verbatim from packages/daemon/test/forwarding-doc-show-execution-read.integration.test.ts
describe("forwarding-doc-show-execution-read.integration.test.ts", () => {
  // A doc-show that carries an execution credential opts into the forwarding port, but only a
  // remote-edge repository has a forwarding target. Local and remote-center cells must serve the
  // read themselves instead of rejecting the opt-in as a mode admission failure.
  test(
    "doc-show with an execution credential reads local and remote-center repositories",
    { timeout: 120_000 },
    async (t) => {
      const probeRoot = mkdtempSync(path.join(tmpdir(), "ha-forwarding-probe-"));
      t.after(() => removeTempRepository(probeRoot));
      const executablePath = writeProviderExecutable(
        path.join(probeRoot, "codex-probe.mjs"),
        `import fs from "node:fs";
  if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);
  fs.readFileSync(0, "utf8");
  console.log(JSON.stringify({ type: "thread.started", thread_id: "probe" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));`,
      );
      const installation = {
          installationId: "forwarding-codex",
          kindId: "codex" as const,
          executablePath,
          version: "1.0.0",
          observedAt: "2026-11-01T00:00:00.000Z",
        },
        centerInstallation = { ...installation, installationId: "forwarding-codex-forward-center" };
      const credentials = new Map<string, string>();
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {
        storage: { "forward-center": { nodeTaskMaterializationPolicy: "include_done" } },
        runtimeDiscover: async () => [installation, centerInstallation],
        runtimeLaunch: (prepared) => {
          const repoId = String(prepared.env.HARNESS_DAEMON_REPO_ID),
            credential = prepared.env.HARNESS_EXECUTION_CREDENTIAL;
          if (credential) credentials.set(repoId, credential);
          return {
            pid: process.pid,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: () => undefined,
            terminate: () => undefined,
          };
        },
      });
      const adminScopes = effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin");
      f.owners.keycloak.permit("lease-owner", "forward-center", adminScopes);
      f.owners.keycloak.permit("person-center", "forward-center", adminScopes);
      const centerRoot = path.join(f.root, "center-repo");
      rosterRepo(centerRoot, "forward-center");
      const registered = await f.host.admin(
        { kind: "register", rootDir: centerRoot, repoId: "forward-center", mode: "remote-center" },
        localAuthFixture(),
      );
      assert.equal(registered.outcome, "applied", JSON.stringify(registered));
      const centerAuth = f.owners.auth({ nodeId: "center-node" });

      const readPlan = async (
        repoId: string,
        rootDir: string,
        writeAuth: Parameters<DaemonHost["run"]>[2],
        executionAuth: Parameters<DaemonHost["run"]>[2],
      ) => {
        const bootstrap = await f.host.run(
          repoId,
          { kind: "settings-update", locale: "en-US", idempotencyKey: `forwarding-settings-${repoId}` },
          writeAuth,
        );
        assert.ok(["applied", "no_changes"].includes(bootstrap.outcome), JSON.stringify(bootstrap));
        const runtimeInstanceId = `forwarding-codex-${repoId}`;
        await registerFixtureRuntimeInstance(f.host, repoId, localAuthFixture(), {
          instanceId: runtimeInstanceId,
          name: "Forwarding read Codex",
          kindId: "codex",
          installationId: repoId === "lease-repo" ? installation.installationId : centerInstallation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "subscription",
        });
        const taskId = `task-read-${repoId}`,
          created = await createRealizedTaskPlanFixture(
            rootDir,
            () => f.host.run(repoId, { kind: "task-create", taskId, title: "Forwarding read" }, writeAuth),
            (planPath) => f.host.run(repoId, { kind: "doc-submit", paths: [planPath] }, writeAuth),
            "Forwarding read",
          ),
          started = await f.host.run(
            repoId,
            { kind: "task-start", taskId, executionId: `execution-read-${repoId}` },
            executionAuth,
          ),
          spawned = await f.host.spawnRuntime(
            repoId,
            {
              runtimeInstanceId,
              cwd: { scope: "repo-root" },
              taskId,
              prompt: "Show the task plan.",
              dispatchKey: `dispatch-read-${repoId}`,
            },
            executionAuth,
          );
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
        assert.equal(credentials.size > 0, true, "the spawn must deliver an execution credential");
        const shown = await f.host.run(
          repoId,
          { kind: "doc-show", path: `${String(created.packagePath)}/task_plan.md` },
          { ...executionAuth, executionCredential: credentials.get(repoId) },
        );
        assert.equal(shown.outcome, "applied", `${repoId}: ${JSON.stringify(shown)}`);
        assert.match(String(shown.evidence), /Forwarding read/u);
      };

      await readPlan("lease-repo", f.repo, localAuthFixture(), localAuthFixture());
      await readPlan("forward-center", centerRoot, localAuthFixture(), centerAuth);
    },
  );
});

// Consolidated verbatim from packages/daemon/test/json-rpc-contracts.integration.test.ts
describe("json-rpc-contracts.integration.test.ts", () => {
  function assertValidationDiagnostic(errors: readonly string[], entity: RegExp, field: string): void {
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, entity);
    assert.match(errors[0]!, new RegExp(`field=${field.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?: |$)`, "u"));
    assert.match(errors[0]!, /actual=/u);
  }
  // prettier-ignore

  test("daemon repo registration derives its closed mode enum at the wire boundary", () => {
    const base = { rootDir: "/tmp/workspace", repoId: "alpha" };
    for (const mode of [undefined, "local", "remote-proxy", "remote-center", "remote-edge"]) assert.equal(parseDaemonRpcParams("daemon.repo.register", { ...base, ...(mode ? { mode } : {}) }).ok, true, String(mode));
    const invalid = parseDaemonRpcParams("daemon.repo.register", { ...base, mode: "invalid" }); assert.equal(invalid.ok, false); if (!invalid.ok) assert.deepEqual(invalid.errors, ["params.mode must be one of local, remote-proxy, remote-center, remote-edge"]);
  });
  test("edge invitation fields cross the shared daemon.rbac.manage wire contract", () => {
    const result = parseDaemonRpcParams("daemon.rbac.manage", {
      operation: "edge-join-create",
      personId: "person-edge",
      username: "edge.operator",
      email: "edge@example.test",
      displayName: "Edge Operator",
      repoIds: ["repo-a", "repo-b"],
      groupIds: ["contributor"],
      nodeLabel: "edge-west",
      transport: "ssh-reverse",
      sshTarget: "macbook-air-via-tencent-prod",
    });
    assert.equal(result.ok, true, result.ok ? "" : result.errors.join("; "));
  });

  // dec_89D06D7360CBEC09795F7B12EC/CH3: every terminal input sequence belongs to its attach generation.
  test("repo.terminal.input requires a nonnegative safe daemon generation in the closed payload", () => {
    const base = { sessionId: "terminal-a", clientSeq: 1, utf8: "x" };
    const check = (payload: unknown) =>
      parseDaemonRpcParams("repo.terminal.input", { repo: { repoId: "alpha" }, payload });
    assert.equal(check({ ...base, daemonGeneration: 7 }).ok, true);
    assert.equal(check(base).ok, false);
    for (const daemonGeneration of [-1, 7.5, Number.MAX_SAFE_INTEGER + 1, "7", null])
      assert.equal(check({ ...base, daemonGeneration }).ok, false, JSON.stringify(daemonGeneration));
    assert.equal(check({ ...base, daemonGeneration: 7, clientSeq: -1 }).ok, false);
    assert.equal(check({ ...base, daemonGeneration: 7, unexpected: true }).ok, false);
  });
  // prettier-ignore

  test("JSON-RPC failures retain the underlying fetch cause in the CLI rejection explanation", async () => {
    const cause = Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
      failure = new TypeError("fetch failed", { cause }),
      server = createJsonRpcProtocolServer({
        host: {
          manageRbac: async () => {
            throw failure;
          },
        } as never,
        build: daemonBuildStamp(),
        authContext: { transportKind: "unix-socket" },
        emit: async () => undefined,
      });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "daemon.rbac.manage",
        params: { operation: "login" },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response);
      const result = response && !Array.isArray(response) && "result" in response ? response.result : null;
      assert.ok(result && typeof result === "object");
      assert.match(
        String((result as Record<string, unknown>).rejectionExplanation),
        /fetch failed.*self-signed certificate \[DEPTH_ZERO_SELF_SIGNED_CERT\]/u,
      );
    } finally {
      server.close();
    }
  });

  // dec_2C49A4516E540906721AF01840: callers express declared commands, never channel envelopes.
  test("retired local Fleet envelope methods are absent from the RPC catalog", () => {
    for (const method of ["daemon.fleet.task.run", "daemon.fleet.doc.sync", "daemon.fleet.conflict.exit"])
      assert.equal(parseDaemonRpcParams(method, { payload: {} }).ok, false, method);
  });
  // prettier-ignore

  test("protocol hello accepts only runtime identity and executor-attribution variables", () => {
    const hello = (sessionEnvironment?: Record<string, unknown>) => parseDaemonRpcParams("protocol.hello", { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit, ...(sessionEnvironment ? { sessionEnvironment } : {}) });
    assert.equal(hello().ok, true);
    assert.equal(hello({ CLAUDE_CODE_SESSION_ID: "claude-session", CODEX_THREAD_ID: "codex-thread", CODEX_SESSION_ID: "codex-thread", HARNESS_ACTOR: "agent:worker" }).ok, true);
    for (const [input, field] of [
      [{ CLAUDE_CODE_HOST_SESSION_ID: "local-wrong" }, "sessionEnvironment.CLAUDE_CODE_HOST_SESSION_ID"],
      [{ CODEX_THREAD_ID: " " }, "sessionEnvironment.CODEX_THREAD_ID"],
      [{ HARNESS_ACTOR: "person:spoof" }, "sessionEnvironment.HARNESS_ACTOR"],
    ] as const) {
      const result = hello(input);
      assert.equal(result.ok, false);
      if (!result.ok) assertValidationDiagnostic(result.errors, /entity=/u, field);
    }
  });
  // prettier-ignore

  test("relation graph contract accepts the materialized ledger row schema and rejects malformed rows", () => {
    const cut = { status: "ready", watermark: 7, sourceRevision: 7 }, payload = { ok: true, ...cut, edges: [{ relationId: "rel_real", workspaceRevision: 6, sourceRef: "decision/dec_REAL/C1", targetRef: "fact/F-REAL", relationType: "evidenced-by", direction: "directed", strength: "strong", origin: "declared", state: "active", targetObservedVersion: 6, currentTargetVersion: 6, freshness: "current", rationale: "Observed.", ownerRef: "decision/dec_REAL", sourcePath: "harness/decisions/decision-dec_REAL/decision.md", recordIndex: 0, current: true }], coverageRows: [{ decisionRef: "decision/dec_REAL", claimRef: "decision/dec_REAL/C1", status: "covered", covered: true, fulfillment: "standing-policy", relationPath: ["rel_real"] }], factAnchors: [{ factRef: "fact/F-REAL", taskId: "task_REAL", factId: "F-REAL", sourcePath: "harness/facts/F-REAL.md" }], facts: [{ schema: "task-fact-row/v1", ref: "fact/F-REAL", taskId: "task_REAL", factId: "F-REAL", statement: "Real observation.", source: "harness/facts/F-REAL.md", observedAt: "2026-08-14T00:00:00.000Z", confidence: "high", memoryClass: "semantic", memoryTags: [], provenance: [], liveness: "standing", invalidated: false, archived: false }], warnings: [] };
    assert.deepEqual(validateDaemonRelationGraph(payload), []);
    assert.deepEqual(validateDaemonRelationGraph({ ...payload, page: { limit: 25, cursor: null, nextCursor: "WyJyZWxfcmVhbCJd" } }), []);
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...payload, page: { limit: 0, cursor: null, nextCursor: null } }), /relation-graph:full/u, "page");
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...payload, coverageRows: [{ ...payload.coverageRows[0], fulfillment: "standing_policy" }] }), /decision\/dec_REAL/u, "coverageRows[0]");
    // The optional uncovered-cause classification is accepted per registered word and
    // rejected on garbage; absence (older daemons, covered rows) stays valid.
    assert.deepEqual(validateDaemonRelationGraph({ ...payload, coverageRows: [{ ...payload.coverageRows[0], status: "uncovered", covered: false, fulfillment: null, freshnessReason: "fulfillment-undeclared" }] }), []);
    assert.deepEqual(validateDaemonRelationGraph({ ...payload, coverageRows: [{ ...payload.coverageRows[0], status: "uncovered", covered: false, fulfillment: null, freshnessReason: "no-live-evidence" }] }), []);
    assert.deepEqual(validateDaemonRelationGraph({ ...payload, coverageRows: [{ ...payload.coverageRows[0], status: "uncovered", covered: false, fulfillment: null, freshnessReason: "refuted", refutingFactRefs: ["fact/F-REAL"] }] }), []);
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...payload, coverageRows: [{ ...payload.coverageRows[0], status: "uncovered", covered: false, fulfillment: null, freshnessReason: "stale" }] }), /decision\/dec_REAL/u, "coverageRows[0]");
    const { observedAt: _observedAt, ...missingObservedAt } = payload.facts[0]; assertValidationDiagnostic(validateDaemonRelationGraph({ ...payload, facts: [missingObservedAt] }), /F-REAL/u, "facts[0]");
    // dec_6B963E9B83AE4AC73FB0A61E81 CH1: the derived `invalidated` boolean is required, not optional prose.
    const { invalidated: _invalidated, ...missingInvalidated } = payload.facts[0]; assertValidationDiagnostic(validateDaemonRelationGraph({ ...payload, facts: [missingInvalidated] }), /F-REAL/u, "facts[0]");
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...payload, facts: [{ ...payload.facts[0], invalidated: "superseded_fact" }] }), /F-REAL/u, "facts[0]");
    const empty = { edges: [], coverageRows: [], factAnchors: [], facts: [] };
    const facets = [
      { ok: true, ...cut, facet: "edges", page: { limit: 500, cursor: null, nextCursor: null }, ...empty, edges: payload.edges, warnings: [] },
      { ok: true, ...cut, facet: "facts", page: { limit: 500, cursor: null, nextCursor: null }, ...empty, facts: [{ anchor: "fact/F-REAL", text: "Real observation.", category: "lesson", taskId: "task_REAL" }], warnings: [] },
      { ok: true, ...cut, facet: "coverageRows", ...empty, coverageRows: payload.coverageRows, warnings: [] },
    ];
    for (const facet of facets) assert.deepEqual(validateDaemonRelationGraph(facet), [], String(facet.facet));
    assert.ok(validateDaemonRelationGraph({ ...facets[0], page: undefined }).length > 0);
    assert.ok(validateDaemonRelationGraph({ ...facets[1], page: { limit: 0, cursor: null, nextCursor: null } }).length > 0);
    // Every facet echoes the fact-type vocabulary (empty outside `facts`); it is declared, not required.
    for (const facet of facets) assert.deepEqual(validateDaemonRelationGraph({ ...facet, domainTypes: [] }), [], `${facet.facet}+domainTypes`);
    assert.deepEqual(validateDaemonRelationGraph({ ...payload, domainTypes: ["lesson"] }), []);
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...facets[2], facet: "unknown" }), /relation-graph:unknown/u, "facet");
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...facets[1], extra: true }), /relation-graph:facts/u, "extra");
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...facets[2], facts: facets[1]!.facts }), /relation-graph:coverageRows/u, "facts");
    assertValidationDiagnostic(validateDaemonRelationGraph({ ...facets[1], facts: [{ ...facets[1]!.facts[0], category: "semantic" }] }), /F-REAL/u, "facts[0]");
  });
  // prettier-ignore

  test("wide GUI read contracts accept only their explicit narrow and page facets", () => {
    const task = (payload: Record<string, unknown>) => parseDaemonRpcParams("repo.tasks.list", { repo: { repoId: "alpha" }, payload });
    const graph = (payload: Record<string, unknown>) => parseDaemonRpcParams("repo.triadic.relationGraph", { repo: { repoId: "alpha" }, payload });
    const decisions = (payload: Record<string, unknown>) => parseDaemonRpcParams("repo.decisions.list", { repo: { repoId: "alpha" }, payload });
    assert.equal(task({ status: "blocked", updatedAfter: "2026-08-01T00:00:00.000Z", updatedBefore: "2026-08-31T00:00:00.000Z", limit: 25, cursor: "WyJ0YXNrLTEiXQ" }).ok, true);
    assert.equal(graph({ status: "retired", limit: 25 }).ok, true);
    assert.equal(graph({ entity: "task/task-1", hops: { direction: "both", relationTypes: ["relates"], maxDepth: 2, maxNodes: 2000 }, status: "active" }).ok, true);
    // Slice A: an entity page read is `entity` + optional status/limit/cursor, with no hops. The
    // neighborhood shape and the page shape are mutually exclusive; each has its own field closure.
    assert.equal(graph({ entity: "decision/dec_1", limit: 25 }).ok, true);
    assert.equal(graph({ entity: "decision/dec_1", status: "active", cursor: "next" }).ok, true);
    assert.equal(graph({ entity: "" }).ok, false);
    assert.equal(graph({ entity: 7 }).ok, false);
    assert.equal(graph({ entity: "task/task-1", facet: "edges" }).ok, false);
    assert.equal(graph({ entity: "task/task-1", relationType: "relates" }).ok, false);
    assert.equal(graph({ entity: "task/task-1", updatedAfter: "2026-08-01T00:00:00.000Z" }).ok, false);
    assert.equal(graph({ entity: "task/task-1", limit: 0 }).ok, false);
    assert.equal(graph({ entity: "task/task-1", hops: { direction: "both", relationTypes: [], maxDepth: 2, maxNodes: 2000 } }).ok, false);
    assert.equal(graph({ hops: { direction: "both", relationTypes: ["relates"], maxDepth: 2, maxNodes: 2000 } }).ok, false);
    assert.equal(graph({ unexpected: true }).ok, false);
    assert.equal(task({ status: "retired" }).ok, false);
    assert.equal(graph({ status: "blocked" }).ok, false);
    assert.equal(task({ limit: 0 }).ok, false);
    assert.equal(graph({ updatedAfter: "later", updatedBefore: "earlier" }).ok, false);
    assert.equal(task({ unexpected: true }).ok, false);
    assert.equal(graph({ facet: "edges", relationType: "derives", state: "active", direction: "directed" }).ok, true);
    for (const facet of ["facts", "coverageRows"]) assert.equal(graph({ facet }).ok, true, facet);
    assert.equal(graph({ facet: "unknown" }).ok, false);
    assert.equal(graph({ facet: "factAnchors" }).ok, false);
    for (const facet of ["edges", "facts"]) {
      assert.equal(graph({ facet, limit: 500, cursor: "next" }).ok, true);
      for (const limit of [0, 501, 1.5, "5"]) assert.equal(graph({ facet, limit }).ok, false);
      assert.equal(graph({ facet, cursor: "" }).ok, false);
    }
    assert.equal(graph({ facet: "coverageRows", limit: 5 }).ok, false);
    assert.equal(graph({ facet: "facts", relationType: "derives" }).ok, false);
    assert.equal(graph({ relationType: "derives" }).ok, false);
    assert.equal(decisions({ projection: "summary" }).ok, true);
    assert.equal(decisions({ projection: "full" }).ok, true);
    assert.equal(decisions({ state: "proposed" }).ok, true);
    assert.equal(decisions({ state: "outcome_retired" }).ok, true);
    assert.equal(decisions({ state: "unknown" }).ok, false);
    assert.equal(decisions({ projection: "compact" }).ok, false);
    assert.equal(decisions({ projection: "summary", extra: true }).ok, false);
  });
  // prettier-ignore

  test("preset process RPC enforces object inputs and keeps status closed", () => {
    const start = { repo: { repoId: "alpha" }, payload: { presetId: "user-canary", entrypoint: "check", inputs: { title: "Canary" }, idempotencyKey: "once" } }, status = { repo: { repoId: "alpha" }, payload: { runId: "run_1" } };
    assert.equal(parseDaemonRpcParams("repo.preset.run.start", start).ok, true); assert.equal(parseDaemonRpcParams("repo.preset.run.start", { ...start, payload: { ...start.payload, allowScripts: true } }).ok, false); assert.equal(parseDaemonRpcParams("repo.preset.run.start", { ...start, payload: { ...start.payload, inputs: "open" } }).ok, false); assert.equal(parseDaemonRpcParams("repo.preset.run.status", status).ok, true); assert.equal(parseDaemonRpcParams("repo.preset.run.status", { ...status, payload: { ...status.payload, retry: true } }).ok, false);
  });
  test("delegation RPCs keep closed payloads without adding renderer actions", () => {
    const cases = new Map<string, Record<string, unknown>>([
      ["repo.residentCeo.delegation.cancel", { delegationId: "del_a", reason: "Withdraw" }],
      [
        "repo.residentCeo.delegate",
        { message: "Review", callerId: "sender", callerKind: "service", idempotencyKey: "request" },
      ],
      ["repo.residentCeo.delegation.read", { delegationId: "del_a" }],
      ["repo.residentCeo.delegations.list", { status: "running", limit: 2 }],
    ]);
    for (const [method, payload] of cases) {
      const repo = { repoId: "alpha" };
      assert.equal(isDaemonActionRoute(method), false, method);
      assert.equal(parseDaemonRpcParams(method, { repo, payload }).ok, true, method);
      assert.equal(parseDaemonRpcParams(method, { repo, payload: { ...payload, unexpected: true } }).ok, false, method);
    }
  });

  // prettier-ignore

  test("GUI action facets are exact, typed, and exclude the generic runner", () => {
    const submission = { completionClaim: "Ready.", deliverables: ["code"], outputs: ["packages/daemon/src/daemon-host/repo-cell.ts"], verificationNotes: ["tests"], knownGaps: [], residualRisks: [], commitSha: "a".repeat(40) }, proposal = { title: "Typed actions", question: "Ship?", riskTier: "medium", urgency: "high", vertical: "software/coding", preset: "standard-task", appliesTo: { modules: ["daemon"], productLines: ["gui"] }, decisionClass: "ordinary", chosen: [{ id: "CH1", text: "Ship" }], rejected: [{ id: "RJ1", text: "Wait", whyNot: "No need" }], body: "# Typed actions\n", claims: [], fulfillments: [] };
    // dec_DBF9CCB96B1A7D35A3214615E1 CH2/CH6: a single explicit handoff facet.
    const cases = new Map<string, Record<string, unknown>>([
      ["repo.residentCeo.config", { runtimeInstanceId: "instance-codex", model: "gpt-5.6-sol", heartbeatIntervalSec: 300 }],
      ["repo.residentCeo.reset-session", {}],
      ["repo.residentCeo.start", {}],
      ["repo.residentCeo.stop", {}],
      ["repo.residentCeo.status", {}],
      ["repo.residentCeo.chat", { message: "Check status." }],
      ["repo.residentCeo.history", { limit: 20, cause: "human-chat" }],
      ["repo.residentCeo.proposals", { status: "pending_approval" }],
      ["repo.residentCeo.approve", { proposalId: "prop_abc123", workId: "work-a" }],
      ["repo.residentCeo.reject", { proposalId: "prop_abc123", reason: "Out of scope" }],
      ["repo.agentRuntime.handoff", { operation: "export", dispatchId: "dispatch_" + "a".repeat(24) }],
      ["daemon.gui.control.request", { kind: "refresh", authorityRepoId: "alpha", reason: "Refresh catalog" }],
      ["repo.task.create", { title: "Create from GUI", presetId: "standard-task" }],
      ["repo.task.materialize", { taskId: "task-a" }],
      ["repo.task.show", { taskId: "task-a" }],
      ["repo.task.rework", { taskId: "task-a", executionId: "execution-a", submissionDigest: `sha256:${"a".repeat(64)}`, takeover: true, reason: "Owner arranges this round" }],
      ["repo.task.start", { taskId: "task-a", executionId: "execution-a" }],
      ["repo.task.progress.append", { taskId: "task-a", executionId: "execution-a", text: "Progress", evidence: [{ type: "test", path: "report.txt", summary: "Passed" }] }],
      ["repo.task.submit", { taskId: "task-a", executionId: "execution-a" }],
      ["repo.task.assign", { taskId: "task-a", expectedVersion: 1, personId: "person-a" }],
      ["repo.task.unassign", { taskId: "task-a", expectedVersion: 2 }],
      // dec_9C43012EBB2754D7112F618F0D / dec_13B7B846B56BFA192533011B91: named canonical aliases.
      ["repo.task.archive", { taskIds: ["task-a"], reason: "Owner received delivery" }],
      ["repo.agentRuntime.incidentDismiss", { dispatchId: "dispatch_" + "a".repeat(24), reason: "Handled" }],
      ["repo.task.escalationResolve", { taskId: "task-a", dispatchId: "dispatch_" + "a".repeat(24), answer: "Continue" }],
      ["repo.task.complete", { taskId: "task-a", executionId: "execution-a" }],
      ["repo.task.consent", { taskId: "task-a", executionId: "execution-a", reviewId: "review-a" }],
      ["repo.task.attest", { taskId: "task-a", gateId: "ci", result: "pass", mode: "override", rationale: "Upstream runner outage" }],
      ["repo.task.pin", { taskId: "task-a" }],
      ["repo.task.unpin", { taskId: "task-a" }],
      ["repo.relation.unrelate", { relationId: "rel_a", reason: "通过", expectedVersion: 3 }],
      ["repo.decision.list", { state: "proposed", legacyRange: { start: 1, end: 4 }, limit: 25, cursor: "WyJkZWNfQSJd" }],
      ["repo.decision.show", { decisionId: "dec_A", includeBody: true }],
      ["repo.decision.propose", proposal],
      ["repo.decision.accept", { decisionId: "dec_A", rationale: "Approved", judgmentOnlyRationale: "Judgment" }],
      ["repo.decision.reject", { decisionId: "dec_A", reason: "Rejected" }],
      ["repo.decision.defer", { decisionId: "dec_A", reason: "Deferred" }],
      ["repo.decision.respondReview", { decisionId: "dec_A", responses: [{ reviewId: "review-a", findingId: "F1", disposition: "rebut", rationale: "Keep the scope", amendmentRef: null }] }],
      ["repo.decision.overrideReview", { decisionId: "dec_A", reviewContentDigest: `sha256:${"a".repeat(64)}`, reviewIds: ["review-a"], reason: "Owner accepts the risk" }],
      ["repo.decision.dispatchReview", { decisionId: "dec_A", expectedDigest: `sha256:${"a".repeat(64)}` }],
      ["repo.doc.show", { path: "decisions/decision-dec_A/artifacts/reports/dispatch-a.md" }],
      ["repo.dossier.synthesize", { slotId: "context", expectedWatermark: 0, watermark: 1, body: "# Context\n" }],
      ["repo.todo.list", { open: true, targetRef: "task/task-a" }],
      ["repo.todo.show", { todoId: "todo-a" }],
      ["repo.todo.add", { text: "Update the README", relate: "task/task-a" }],
      ["repo.todo.done", { todoId: "todo-a", expectedVersion: 2 }],
      ["repo.todo.reopen", { todoId: "todo-a", expectedVersion: 3 }],
      ["repo.todo.archive", { todoId: "todo-a", expectedVersion: 4 }],
      ["repo.todo.relate", { todoId: "todo-a", targetRef: "fact/F-12345678" }],
      ["repo.todo.promote", { todoId: "todo-a", work: "work-a" }],
      ["repo.channel.list", { channelKind: "webhook", direction: "inbound", limit: 25 }],
      ["repo.channel.deliver", { channelKind: "webhook", summary: "Inbound webhook", body: "Hello", senderRef: "bot-a", idempotencyKey: "deliver-once" }],
      ["repo.channel.send", { channelKind: "webhook", recipientRef: "person-a", summary: "Outbound webhook", body: "Reply", route: "local-loopback", idempotencyKey: "send-once" }],
      ["repo.peer.inbox", { state: "open", limit: 25 }],
      ["repo.peer.reply", { requestId: "peer-req-a", outcome: "answered", claim: "Handled", idempotencyKey: "peer-reply-once" }],
      ["repo.peer.promote", { requestId: "peer-req-a", work: "work-a", title: "Promoted peer task", idempotencyKey: "peer-promote-once" }],
      ["repo.vertical.kind.upsert", { kindId: "runbook", declaration: { id: "runbook" }, expectedVersion: 2 }],
      ["repo.vertical.kind.publishSchema", { kindId: "runbook", attributes: { owner: { type: "string" } }, expectedVersion: 3 }],
      ["repo.vertical.kind.retire", { kindId: "runbook", reason: "Superseded", expectedVersion: 4 }],
      ["repo.entity.import", { entityKind: "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94", locator: "harness/adr/ADR-0001-example.md", mode: "snapshot", expectedVersion: 0, title: "Example ADR" }],
      ["repo.entity.update", { entityKind: "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94", entityId: "ADR-abc", expectedVersion: 7, title: "Updated", locator: "harness/adr/ADR-0002.md", contentVersion: "git:abc", attributes: { region: "north", fiscalYear: 2026 } }],
      ["repo.entity.archive", { entityKind: "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94", entityId: "ADR-abc", expectedVersion: 8, reason: "Superseded" }],
      ["repo.entity.delete", { entityKind: "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94", entityId: "ADR-abc", expectedVersion: 8, reason: "Retired with its content" }],
      ["repo.entity.unpin", { entityRef: "decision/dec_A" }],
      ["repo.receipt.show", { opId: "op_A" }],
      ["repo.settings.update", { defaultPreset: "strict-task", locale: "zh-CN", idempotencyKey: "settings-once" }],
      ["repo.gui.catalog.reread", {}],
      ["repo.agentRuntime.spawn", { runtimeInstanceId: "instance-codex", cwd: { scope: "repo-root" }, prompt: "Inspect", taskId: null, dispatchKey: "runtime-once" }],
      ["repo.agent.entity.write", { declaration: { schema: "agent-declaration/v1", id: "gui-created-agent", name: "GUI Created Agent", instructions: "Keep the roster intact.\nSecond line.", runtimes: [{ type: "codex", model: "gpt-5.6-terra" }], role: "worker", skills: [{ id: "review", path: "skills/review" }], prompts: ["prompt://gui"], preset: "standard-task" } }],
      ["repo.squad.entity.write", { declaration: { schema: "squad-declaration/v1", id: "gui-created-squad", name: "GUI Created Squad", leader: "gui-created-agent", workers: ["gui-created-agent"], leaderTurnBudget: 8, roster: "## GUI Squad\n\n  GUI Created Agent\n\n" } }],
      ["repo.agent.entity.retire", { agentId: "gui-created-agent", reason: "Superseded", successor: "gui-next-agent" }],
      ["repo.agent.entity.delete", { agentId: "gui-created-agent", reason: "History retained", expectedVersion: 3 }],
      ["repo.squad.entity.delete", { squadId: "gui-created-squad", reason: "History retained", expectedVersion: 2 }],
      ["repo.schedule.create", { scheduleId: "schedule-a", name: "Schedule A", mode: "detect", everyMs: 300000, agentId: "agent-a", mission: "Run A.", idempotencyKey: "schedule-create-once" }],
      ["repo.schedule.update", { scheduleId: "schedule-a", name: "Updated A", mode: "remediate", everyMs: 600000, agentId: "agent-a", mission: "Run updated A.", reasoningEffort: null, idempotencyKey: "schedule-update-once" }],
      ["repo.schedule.delete", { scheduleId: "schedule-a", reason: "retired", idempotencyKey: "schedule-delete-once" }],
      ["repo.schedule.enable", { scheduleId: "schedule-a", idempotencyKey: "schedule-enable-once" }],
      ["repo.schedule.disable", { scheduleId: "schedule-a", idempotencyKey: "schedule-disable-once" }],
      ["repo.schedule.runNow", { scheduleId: "schedule-a", idempotencyKey: "schedule-run-once" }],
      ["repo.agentRuntime.cancel", { runtimeSessionId: "runtime-session-a" }],
      ["repo.agentRuntime.steer", { runtimeSessionId: "runtime-session-a", prompt: "Adjust course." }],
      ["repo.terminal.spawn", { idempotencyKey: "terminal-once", backend: "direct-pty", name: "Shell", cwd: { scope: "repo-root" }, shellProfileId: "default" }],
      ["repo.terminal.input", { sessionId: "terminal-a", daemonGeneration: 7, clientSeq: 1, utf8: "pwd\n" }],
      ["repo.terminal.resize", { sessionId: "terminal-a", cols: 100, rows: 30 }],
      ["repo.terminal.detach", { sessionId: "terminal-a", attachmentId: "attachment-a" }],
      ["repo.terminal.terminate", { sessionId: "terminal-a", confirmed: true }]
    ]);
    assert.deepEqual(daemonActionRoutes.map(({ method }) => method), [...cases.keys()]); assert.equal(daemonActionRoutes.some(({ method }) => method === "repo.task.run"), false);
    assert.equal(isDaemonActionRoute("repo.task.create"), true);
    assert.equal(isNamedActionRoute("repo.task.create"), false, "task creation is also an existing preset RPC");
    for (const [method, payload] of cases) { const params = method.startsWith("daemon.") ? { payload } : { repo: { repoId: "alpha" }, payload }; assert.equal(parseDaemonRpcParams(method, params).ok, true, method); assert.equal(parseDaemonRpcParams(method, { ...params, payload: { ...payload, unexpected: true } }).ok, false, `${method}: unknown`); }
    const terminalSpawn = cases.get("repo.terminal.spawn")!; assert.equal(parseDaemonRpcParams("repo.terminal.spawn", { repo: { repoId: "alpha" }, payload: { ...terminalSpawn, backend: "tmux" } }).ok, true); assert.equal(parseDaemonRpcParams("repo.terminal.spawn", { repo: { repoId: "alpha" }, payload: { ...terminalSpawn, backend: "remote" } }).ok, false); const { backend: _backend, ...missingBackend } = terminalSpawn; assert.equal(parseDaemonRpcParams("repo.terminal.spawn", { repo: { repoId: "alpha" }, payload: missingBackend }).ok, false);
    assert.deepEqual(actionForDaemonMethod("repo.task.create", cases.get("repo.task.create")!), {
      kind: "task-create",
      ...cases.get("repo.task.create"),
    });
    // 评审回应闭集:disposition 只有 adopt/rebut,理由必填,amendmentRef 为 null 或非空串;处置至少列一条评审。
    for (const response of [{ reviewId: "review-a", findingId: "F1", disposition: "accept", rationale: "x", amendmentRef: null }, { reviewId: "review-a", findingId: "F1", disposition: "adopt", rationale: "", amendmentRef: null }, { reviewId: "review-a", findingId: "F1", disposition: "adopt", rationale: "x" }, { reviewId: "review-a", findingId: "F1", disposition: "adopt", rationale: "x", amendmentRef: null, actor: "agent:x" }])
      assert.equal(parseDaemonRpcParams("repo.decision.respondReview", { repo: { repoId: "alpha" }, payload: { decisionId: "dec_A", responses: [response] } }).ok, false, JSON.stringify(response));
    assert.equal(parseDaemonRpcParams("repo.decision.respondReview", { repo: { repoId: "alpha" }, payload: { decisionId: "dec_A", responses: [] } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.decision.overrideReview", { repo: { repoId: "alpha" }, payload: { decisionId: "dec_A", reviewContentDigest: `sha256:${"a".repeat(64)}`, reviewIds: [], reason: "x" } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.decision.list", { repo: { repoId: "alpha" }, payload: { limit: 0 } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.decision.list", { repo: { repoId: "alpha" }, payload: { limit: 501 } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.decision.list", { repo: { repoId: "alpha" }, payload: { cursor: "" } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.agentRuntime.spawn", { repo: { repoId: "alpha" }, payload: { runtimeInstanceId: "instance-codex", cwd: { scope: "repo-root" }, taskId: "task-a", dispatchKey: "task-derived" } }).ok, true);
    assert.equal(parseDaemonRpcParams("repo.agentRuntime.spawn", { repo: { repoId: "alpha" }, payload: { runtimeInstanceId: "instance-codex", cwd: { scope: "repo-root" }, taskId: null, dispatchKey: "missing-mission" } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.task.submit", { repo: { repoId: "alpha" }, payload: { taskId: "task-a", executionId: "execution-a", submission } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.decision.propose", { repo: { repoId: "alpha" }, payload: { ...proposal, appliesTo: { ...proposal.appliesTo, extra: [] } } }).ok, false);
    for (const payload of [{ taskId: "task-a" }, { taskId: "task-a", executionId: "execution-a", amend: true }]) {
      const call = { method: "repo.task.submit", params: { repo: { repoId: "alpha" }, payload } };
      assert.deepEqual(JSON.parse(serializeDaemonRpcCall(call)), call);
      assert.equal(parseDaemonRpcParams(call.method, call.params).ok, true);
    }
    const retiredPacket = JSON.parse(readFileSync("packages/daemon/fixtures/contracts/gui-task-submit-packet-invalid.json", "utf8"));
    assert.equal(parseDaemonRpcParams(retiredPacket.method, retiredPacket.params).ok, false);
    assert.throws(() => serializeDaemonRpcCall(retiredPacket), /submission/u);
    assert.equal(parseDaemonRpcParams("repo.task.submit", { repo: { repoId: "alpha" }, payload: { taskId: "task-a", amend: "true" } }).ok, false);
    assert.deepEqual(actionForDaemonMethod("repo.task.submit", cases.get("repo.task.submit")!), { kind: "task-submit", ...cases.get("repo.task.submit")! }); assert.deepEqual(actionForDaemonMethod("repo.task.complete", cases.get("repo.task.complete")!), { kind: "task-complete", ...cases.get("repo.task.complete")! });
    // The GUI attest facet is the same closed task-attest action the CLI builds; admission stays in the daemon handler.
    assert.deepEqual(actionForDaemonMethod("repo.task.attest", cases.get("repo.task.attest")!), { kind: "task-attest", ...cases.get("repo.task.attest")! });
    assert.equal(parseDaemonRpcParams("repo.task.attest", { repo: { repoId: "alpha" }, payload: { taskId: "task-a", gateId: "ci" } }).ok, false);
    assert.equal(parseDaemonRpcParams("repo.task.attest", { repo: { repoId: "alpha" }, payload: { taskId: "task-a", gateId: "ci", result: "pass", executor: { kind: "agent", id: "runtime" } } }).ok, false);
  });

  test("runtime steer is a GUI action with a real consumer (W3-T1 AgentSteering) and rejects invalid selectors", () => {
    const call = (payload: Record<string, unknown>) =>
      parseDaemonRpcParams("repo.agentRuntime.steer", { repo: { repoId: "alpha" }, payload });
    // dec_C0AF8CBBFFECF71F4F34FB76F9 CH2/CH4:AgentSteering 的追加指令写入必须走统一 runtime
    // 客户端。2026-10-14 把 steer 移出 GUI 面时还没有消费者;W3-T1 接线后恢复该 facet。
    assert.equal(
      daemonActionRoutes.some(({ method }) => method === "repo.agentRuntime.steer"),
      true,
    );
    assert.equal(call({ dispatchId: "dispatch-a", prompt: "Change direction." }).ok, true);
    assert.equal(call({ runtimeSessionId: "runtime-a", prompt: "Change direction." }).ok, true);
    assert.equal(call({ prompt: "Missing selector." }).ok, false);
    assert.equal(
      call({ dispatchId: "dispatch-a", runtimeSessionId: "runtime-a", prompt: "Both selectors." }).ok,
      false,
    );
    assert.equal(call({ dispatchId: "dispatch-a", prompt: "" }).ok, false);
    // #4372 compare-and-steer: the expectation rides the same method; the daemon validates its fields.
    assert.equal(call({ dispatchId: "dispatch-a", prompt: "Steer.", expected: { dispatchId: "dispatch-a" } }).ok, true);
    assert.equal(call({ dispatchId: "dispatch-a", prompt: "Steer.", expected: "dispatch-a" }).ok, false);
    assert.equal(call({ dispatchId: "dispatch-a", prompt: "Steer.", expectedLeaf: "dispatch-a" }).ok, false);
  });
  // prettier-ignore

  test("GUI command receipts and task supplements reject unknown, missing, and mistyped fields", () => {
    const proof = { committedRevision: 0, appliedCut: 0, durable: true, canonicalVisible: true, worktreeVisible: null }, receipt = { schema: "command-receipt/v2", ok: true, command: "decision-list", outcome: "applied", opId: "read:decision-list", revision: 0, evidence: "{}", visibility: "center", proof };
    assert.deepEqual(validateDaemonGuiCommandReceipt(receipt), []); assert.notDeepEqual(validateDaemonGuiCommandReceipt({ ...receipt, extra: true }), []); const { schema: _schema, ...missing } = receipt; assert.notDeepEqual(validateDaemonGuiCommandReceipt(missing), []); assert.notDeepEqual(validateDaemonGuiCommandReceipt({ ...receipt, revision: "0" }), []);
  const availability = { consents: "unknown", gateWitnesses: "unknown" }, placement = { productLines: [], spawningDecisionIds: [], parentTaskId: null, origin: "native", engine: "kernel/task-lifecycle/v1", packageDisposition: "active", provenance: [{ kind: "canonical-event", ref: "task/task-old" }] }, old = { ok: true, status: "ready", watermark: 0, sourceRevision: 0, warnings: [], invalidRows: [], rows: [{ taskId: "task-old", packagePath: null, generation: "v1", workspaceRevision: 0, createdAt: null, completedAt: null, updatedAt: "2026-08-14T00:00:00.000Z", snapshot: { revision: 0, task: null, executions: [], reviews: [], edgesTaken: [], lease: null, decisionRelations: [] }, coordinationStatus: "unknown", snapshotAvailability: availability, closeoutAssessment: { readiness: "missing", blocker: "execution", gates: [] }, blockingAssessment: { taskId: "task-old", state: "clear", label: "none", blockers: [], warnings: [] }, deliveryStage: null, placement, board: { columnId: null, rank: 5 }, visibility: { archived: false, noise: false }, capabilities: [{ id: "start", available: false, reason: "unknown" }, { id: "progress", available: false, reason: "unknown" }, { id: "submit", available: false, reason: "unknown" }, { id: "review", available: false, reason: "unknown" }, { id: "complete", available: false, reason: "unknown" }, { id: "archive", available: false, reason: "unknown" }], phase: { index: null, reason: "phase_unresolved", steps: ["planned", "active", "submitted", "in_review", "done"] }, risk: { flagged: true }, workspace: null, executionEvidence: [] }] };
    assert.deepEqual(validateDaemonTaskSnapshotList(old), []); assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...old, rows: [{ ...old.rows[0]!, unknown: true }] }), []); const { placement: _placement, ...withoutPlacement } = old.rows[0]!; assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...old, rows: [withoutPlacement] }), []); assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...old, rows: [{ ...old.rows[0]!, executionEvidence: [{ executionId: 1, origin: "native", outputs: [] }] }] }), []);
    const metadata = { idempotencyKey: null, parentTaskId: null, workKind: "feat", riskTier: "medium", urgency: "high", verticalId: "software/coding", presetId: "standard-task", profileId: "default", moduleKey: "daemon", slug: "current-task", surfaces: ["cli"], longRunning: false, fromLegacyId: null }, provenance = [{ runtime: "unavailable", sessionId: null, transcriptReachability: "unavailable", boundAt: "2026-08-14T00:00:00.000Z" }], currentTask = { schema: "task/v2", taskId: "task-current", title: "Current task", taskClass: "standard", status: "blocked", graph: {}, currentNode: "implementation", iteration: 0, createdBy: { principal: { personId: "person-owner" }, executor: null }, completionGateIds: [], presetSnapshotDigest: null, provenance, pinned: true, metadata, packageDisposition: "archived", supersededBy: "task-next", contractVersion: 1 }, current = { ...old, rows: [{ ...old.rows[0]!, taskId: "task-current", coordinationStatus: "blocked", snapshot: { ...old.rows[0]!.snapshot, task: currentTask } }] };
    assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...old, rows: [{ ...old.rows[0]!, coordinationStatus: "weird" }] }), []);
    assert.deepEqual(validateDaemonTaskSnapshotList(current), []); assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...current, rows: [{ ...current.rows[0]!, snapshot: { ...current.rows[0]!.snapshot, task: { ...currentTask, metadata: { ...metadata, unknown: true } } } }] }), []);
    assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...current, rows: [{ ...current.rows[0]!, snapshot: { ...current.rows[0]!.snapshot, task: { ...currentTask, provenance: [{ runtime: "unavailable", sessionId: null, boundAt: "2026-08-14T00:00:00.000Z" }] } } }] }), []);
    assert.deepEqual(validateDaemonTaskSnapshotList({ ...current, page: { limit: 25, cursor: null, nextCursor: "WyJ0YXNrLWN1cnJlbnQiXQ" } }), []);
    assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...current, page: { limit: 501, cursor: null, nextCursor: null } }), []);
    const { pinned: _pinned, ...withoutPinned } = currentTask; assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...current, rows: [{ ...current.rows[0]!, snapshot: { ...current.rows[0]!.snapshot, task: withoutPinned } }] }), []); assert.notDeepEqual(validateDaemonTaskSnapshotList({ ...current, rows: [{ ...current.rows[0]!, snapshot: { ...current.rows[0]!.snapshot, task: { ...currentTask, pinned: "true" } } }] }), []);
  });
  // prettier-ignore

  test("JSON-RPC failure receipt carries formal operation identity and origin", async () => {
    const host = { run: async () => { throw new Error("unused"); }, read: async () => { throw new Error("unused"); }, attach: async () => { throw new Error("unused"); }, issueRuntimeWitness: async () => { throw new Error("unused"); }, bindRuntimeWitness: () => { throw new Error("unused"); }, publishRuntimeWitness: () => { throw new Error("unused"); }, bootstrap: async () => ({}), admin: async () => ({}),
      status: () => ({ daemonId: "test", pid: process.pid, repos: [] }), close: async () => undefined };
    const server = createJsonRpcProtocolServer({ host, build: daemonBuildStamp(), authContext: { transportKind: "unix-socket" }, emit: async () => undefined });
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "protocol.hello", params: { protocolVersion: { major: 2, minor: 0 } } });
    assert.ok(response && !Array.isArray(response) && "result" in response); if (response && !Array.isArray(response) && "result" in response) {
      const receipt = response.result as Record<string, unknown>; assert.deepEqual(receipt, { schema: "command-receipt/v2", ok: false, command: "protocol.hello", outcome: "op_rejected", opId: "N/A", origin: "daemon", code: "incompatible_protocol_version", evidence: "rejection:incompatible_protocol_version", rejectionExplanation: `Daemon protocol is outside the current/previous window: local ${JSON.stringify(currentDaemonProtocolVersion)}, peer {"major":2,"minor":0}. Use the CLI installed with the daemon release, or select an isolated development/test daemon.`, error: { code: "incompatible_protocol_version" } }); }
    await server.handle({ jsonrpc: "2.0", id: 2, method: "protocol.hello", params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit } });
    const unknown = await server.handle({ jsonrpc: "2.0", id: 3, method: "repo.agentRuntime.spawn", params: { repo: { repoId: "alpha" }, payload: { runtimeInstanceId: "codex", cwd: { scope: "repo-root" }, prompt: "Inspect", taskId: null, dispatchKey: "unknown", permission_mode: "read-only" } } });
    assert.ok(unknown && !Array.isArray(unknown) && "result" in unknown); if (unknown && !Array.isArray(unknown) && "result" in unknown) { const receipt = unknown.result as Record<string, unknown>, diagnostic = receipt.diagnostic as Record<string, unknown>; assert.equal(receipt.code, "unknown_field"); assert.deepEqual({ kind: diagnostic.kind, entity: diagnostic.entity, field: diagnostic.field, actual: diagnostic.actual }, { kind: "validation", entity: "repo.agentRuntime.spawn", field: "permission_mode", actual: "unknown" }); assert.match(String(diagnostic.expectation), /Allowed fields:.*agentId.*permissionMode/u); }
    const malformed = await server.handle({ jsonrpc: "2.0", id: 4, method: "daemon.status", params: "not-an-object" });
    assert.ok(malformed && !Array.isArray(malformed) && "result" in malformed); if (malformed && !Array.isArray(malformed) && "result" in malformed) assert.equal((malformed.result as Record<string, unknown>).code, "invalid_request");
  });
  test("JSON-RPC read failures retain native SQLite result details", async (t) => {
    const sqliteError = Object.assign(new Error("database is locked"), {
        code: "ERR_SQLITE_ERROR",
        errcode: 5,
        errstr: "database is locked",
      }),
      host = {
        read: async () => {
          throw sqliteError;
        },
      } as never,
      server = createJsonRpcProtocolServer({
        host,
        build: daemonBuildStamp(),
        authContext: { transportKind: "unix-socket" },
        emit: async () => undefined,
      });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "repo.tasks.list",
        params: { repo: { repoId: "sqlite-error" }, payload: { limit: 1 } },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response);
      if (response && !Array.isArray(response) && "result" in response) {
        t.diagnostic(`SQLite rejection receipt: ${JSON.stringify(response.result)}`);
        assert.deepEqual((response.result as { error: unknown }).error, {
          code: "ERR_SQLITE_ERROR",
          errcode: 5,
          errstr: "database is locked",
        });
      }
    } finally {
      server.close();
    }
  });
  // prettier-ignore

  test("local daemon stop acknowledges the control request and triggers shutdown", async () => {
    let shutdowns = 0;
    const host = { status: () => ({ daemonId: "stop-test", pid: process.pid, repos: [] }) } as never;
    const server = createJsonRpcProtocolServer({ host, build: daemonBuildStamp(), authContext: { transportKind: "unix-socket" }, emit: async () => undefined, requestShutdown: () => { shutdowns += 1; } });
    await server.handle({ jsonrpc: "2.0", id: 1, method: "protocol.hello", params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit } });
    const response = await server.handle({ jsonrpc: "2.0", id: 2, method: "daemon.stop", params: {} });
    assert.ok(response && !Array.isArray(response) && "result" in response); if (response && !Array.isArray(response) && "result" in response) assert.deepEqual(response.result, { ok: true, command: "daemon-stop", pid: process.pid });
    assert.equal(shutdowns, 1);
  });
  test("node auto-claim configuration forwards only the local policy to the host control", async () => {
    let configured: { policy: JsonObject; auth: unknown } | undefined,
      sessionLookups = 0;
    const policy = {
        schema: "node-auto-claim/v1",
        enabled: false,
        allowedSources: { personIds: [], teamIds: [] },
        allowedAgentIds: [],
        maxConcurrent: 1,
      },
      authContext = {
        transportKind: "unix-socket" as const,
        unixSocketOwnerBoundary: {
          ownerUid: process.getuid?.() ?? 0,
          source: "unix-socket-filesystem-owner-boundary" as const,
        },
      },
      host = {
        configureNodeAutoClaim: async (value: JsonObject, auth: unknown) => {
          configured = { policy: value, auth };
          return { ok: true, command: "daemon-auto-claim-configure" };
        },
      } as never,
      server = createJsonRpcProtocolServer({
        host,
        build: daemonBuildStamp(),
        authContext,
        emit: async () => undefined,
        sessionPrincipal: async () => {
          sessionLookups += 1;
          return undefined;
        },
      });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "daemon.nodeAutoClaim.configure",
        params: { policy },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response);
      assert.deepEqual(configured, { policy, auth: authContext });
      assert.equal(sessionLookups, 0, "local controls must not depend on an OIDC session lookup");
      assert.deepEqual(response.result, { ok: true, command: "daemon-auto-claim-configure" });
    } finally {
      server.close();
    }
  });
  // The readiness projection reports an unavailable canonical Git cut with no basis commit. Before the
  // ledger owned its own repository the outer repository always had a HEAD, so that branch was
  // unreachable and the wire validator was free to demand a sha; once it became reachable the producer
  // was emitting a value its own validator rejected. This pins producer and validator to each other.
  // prettier-ignore
  test("decision readiness survives the wire when the canonical Git cut is unavailable", () => {
    const decision = { decisionId: "dec_1", proposedAt: "2026-01-01T00:00:00Z", appliesTo: { modules: ["packages/kernel"], productLines: [] } };
    const noCut = projectDecisionReadiness({ rootDir: "/nonexistent", commitSha: "", decisions: [decision] }, { run: () => ({ ok: false, stdout: "" }) });
    assert.equal(noCut[0]?.basisCommitSha, "");
    assert.equal(noCut[0]?.appliesToDrift.state, "unknown");
    assert.deepEqual(validateDaemonDecisionList(decisionList(noCut[0]!)), []);
    assert.deepEqual(validateDaemonDecisionList({ ...decisionList(noCut[0]!), projection: "full" }), []);
    const summary = decisionSummaryRead();
    assert.deepEqual(validateDaemonDecisionList(summary), []);
    assertValidationDiagnostic(validateDaemonDecisionList({ ...summary, decisions: [{ ...summary.decisions[0]!, readiness: noCut[0] }] }), /dec_1/u, "decisions[0]");
    assertValidationDiagnostic(validateDaemonDecisionList({ ...summary, decisions: [{ ...summary.decisions[0]!, state: "unknown" }] }), /dec_1/u, "decisions[0]");

    const verdictWithoutBasis = { ...noCut[0]!, appliesToDrift: { ...noCut[0]!.appliesToDrift, state: "clear" as const } };
    assertValidationDiagnostic(validateDaemonDecisionList(decisionList(verdictWithoutBasis)), /dec_1/u, "decisions[0]");
  });
  // A flag can be declared on the init command, parsed by the CLI, and honored by the bootstrap
  // implementation while the wire shape still rejects it — the CLI and the RPC params are two
  // separate declarations of the same request. This walks the declared flags so the next one added
  // to init cannot repeat that.
  // prettier-ignore
  test("every declared ha init flag survives the daemon.repo.bootstrap wire params", () => {
    const command = daemonProtocolCommands.find((candidate) => candidate.id === "repo-bootstrap");
    assert.ok(command, "the init command must stay declared as repo-bootstrap");
    const base = { rootDir: "/tmp/workspace", repoId: "alpha", personId: "owner", displayName: "Owner" };
    for (const input of command.inputs) {
      const field = (input as { readonly field?: string }).field ?? input.name.slice(2).replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase());
      const parsed = parseDaemonRpcParams("daemon.repo.bootstrap", { ...base, [field]: input.kind === "boolean" ? true : "value" });
      assert.equal(parsed.ok, true, `${input.name} reaches the daemon as params.${field}, which the wire shape rejects`);
    }
  });

  test("repo.settings.update accepts every settings-contract field and nothing else", () => {
    // 契约(kernel 单源)加字段而 wire 白名单没跟上时,GUI 整表提交会被 unknown_field 静默拒收
    // (2026-09-18 实测:restoreDrillRetention/gatesFromDocument 漂移让每次提交都 op_rejected)。
    const route = daemonActionRoutes.find((candidate) => candidate.method === "repo.settings.update");
    assert.ok(route, "the settings update route must stay declared");
    const allowed = new Set(Object.keys(route.params.fields.payload!.fields)),
      expected = new Set([...settingsUpdateInputFields.map(({ field }) => field), "idempotencyKey"]);
    assert.deepEqual(
      [...allowed].sort(),
      [...expected].sort(),
      "wire whitelist must equal the kernel contract fields plus the transport key",
    );
    const sample = (descriptor: { readonly type: string; readonly enum?: readonly string[] }): unknown =>
      descriptor.enum?.[0] ??
      (descriptor.type === "boolean"
        ? true
        : descriptor.type === "number"
          ? 3
          : descriptor.type === "string-array" || descriptor.type === "json-object-array"
            ? []
            : descriptor.type === "json-object"
              ? {}
              : "value");
    for (const descriptor of settingsUpdateInputFields) {
      // 基础字段保证「至少一个真实设置字段」语义成立;transport 字段(expectedVersion)单独发
      // 本就应当被拒。
      const parsed = parseDaemonRpcParams("repo.settings.update", {
        repo: { repoId: "alpha" },
        payload: {
          roles: { defaultReviewer: "probe" },
          [descriptor.field]: sample(descriptor),
          idempotencyKey: "probe",
        },
      });
      assert.equal(parsed.ok, true, `contract field ${descriptor.field} must survive the wire shape`);
    }
    const rejected = parseDaemonRpcParams("repo.settings.update", {
      repo: { repoId: "alpha" },
      payload: { notASettingsField: true, idempotencyKey: "probe" },
    });
    assert.equal(rejected.ok, false);
  });

  test("repo.settings.update leaves semantic value rejection to the kernel compiler", () => {
    const parsed = parseDaemonRpcParams("repo.settings.update", {
      repo: { repoId: "alpha" },
      payload: { agendaPinLimit: 0, idempotencyKey: "invalid-limit" },
    });
    assert.equal(parsed.ok, true, "the transport accepts a correctly typed numeric setting");
    if (!parsed.ok) return;
    const payload = (parsed.params as { readonly payload: Readonly<Record<string, unknown>> }).payload;
    assert.throws(() => SETTINGS_DECLARATION_RUNTIME.applyRepositoryAction(INITIAL_SETTINGS_V1, payload), {
      message: "agendaPinLimit must be an integer in its declared range.",
    });
  });
  function decisionList(readiness: unknown): Record<string, unknown> {
    return {
      ok: true,
      warnings: [],
      decisions: [
        {
          schema: "decision-row/v1",
          decisionId: "dec_1",
          path: "harness/decisions/decision-dec_1/decision.md",
          state: "in_effect",
          title: "t",
          question: "q",
          riskTier: "low",
          urgency: "low",
          vertical: "v",
          preset: "p",
          decisionClass: "c",
          proposedAt: "2026-01-01T00:00:00Z",
          decidedAt: null,
          workspaceRevision: 1,
          appliesTo: {},
          proposer: {},
          arbiter: null,
          body: null,
          chosen: [],
          rejected: [],
          claims: [],
          provenance: [
            {
              runtime: "unavailable",
              sessionId: null,
              transcriptReachability: "unavailable",
              boundAt: "2026-01-01T00:00:00Z",
            },
          ],
          judgmentConsents: [],
          reviews: [],
          reviewResponses: [],
          reviewOverrides: [],
          relations: [],
          currentReviewContentDigest: null,
          acceptReviewReadiness: null,
          reviewDispatches: [],
          capabilities: [
            { id: "accept", available: false, reason: "invalid_transition" },
            { id: "reject", available: false, reason: "invalid_transition" },
            { id: "defer", available: false, reason: "invalid_transition" },
            { id: "supersede", available: true, reason: null },
            { id: "retire", available: true, reason: null },
          ],
          claimsOpen: true,
          readiness,
        },
      ],
    };
  }

  test("invalid GUI write receipts retain their request id and leave the connection usable", async (t) => {
    const input = new PassThrough(),
      output = new PassThrough(),
      frames: Record<string, unknown>[] = [];
    output.on("data", (chunk: Buffer) => {
      frames.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>);
    });
    let writes = 0;
    const host = {
      run: async () => {
        writes += 1;
        return { outcome: "applied", opId: "write:settings", revision: "invalid", evidence: "{}" };
      },
      status: () => ({ daemonId: "receipt-test", pid: process.pid, repos: [] }),
    } as never;
    const connection = serveJsonRpcStream({
      input,
      output,
      transportKind: "unix-socket",
      authContext: { transportKind: "unix-socket" },
      createProtocolServer: (authContext, emit) =>
        createJsonRpcProtocolServer({ host, build: daemonBuildStamp(), authContext, emit }),
    });
    const client = new JsonRpcLineClient(output, input);
    try {
      await client.request(
        "protocol.hello",
        { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
        2_000,
      );
      const result = (await client.request(
        "repo.settings.update",
        {
          repo: { repoId: "receipt-test" },
          payload: { agendaPinLimit: 3, idempotencyKey: "receipt-test" },
        },
        2_000,
      )) as Record<string, unknown>;
      t.diagnostic(`write response: ${JSON.stringify(frames[1])}`);
      assert.equal(writes, 1);
      assert.equal(frames[1]?.id, 2);
      assert.equal(result.ok, false);
      assert.equal(result.code, "invalid_result");
      assert.match(String(result.rejectionExplanation), /revision/u);
      assert.match(String(result.rejectionExplanation), /contract validation/u);
      assert.match(String(result.rejectionExplanation), /may already have taken effect.*refresh/u);
      const next = await client.request("daemon.status", {}, 2_000);
      assert.equal(frames[2]?.id, 3);
      assert.deepEqual(next, { ok: true, daemonId: "receipt-test", pid: process.pid, repos: [] });
    } finally {
      client.close();
      await connection.close();
    }
  });
});

// Consolidated verbatim from packages/daemon/test/json-rpc-parked-wait.integration.test.ts
describe("json-rpc-parked-wait.integration.test.ts", () => {
  interface ParkedWaitServerInput {
    readonly connectionSignal?: AbortSignal;
    readonly started: (method: string) => void;
    readonly settled: (method: string) => void;
  }

  // The host's await never settles on its own: every resolution in these tests comes from the
  // parked-wait abandonment paths under test.
  function parkedAwaitServer(input: ParkedWaitServerInput) {
    const host = {
      awaitRuntimeSessions: () => new Promise<never>(() => undefined),
      read: async () => ({
        schema: "daemon-observe-tail/v1",
        ok: true,
        repoId: "parked-wait",
        mode: "local",
        kind: "lifecycle",
        direction: "history",
        status: "ready",
        items: [],
        historyCursor: null,
        liveCursor: null,
        sourceCursor: null,
        done: true,
      }),
      status: () => ({ daemonId: "parked-wait", pid: process.pid, repos: [] }),
    } as never as DaemonHost;
    return createJsonRpcProtocolServer({
      host,
      build: daemonBuildStamp(),
      authContext: {
        transportKind: "unix-socket",
        ...(input.connectionSignal ? { connectionSignal: input.connectionSignal } : {}),
      },
      emit: async () => undefined,
      onRequestStarted: input.started,
      onRequestSettled: input.settled,
    });
  }

  const helloRequest = {
      jsonrpc: "2.0" as const,
      id: 1,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
    },
    awaitRequest = (id: number) => ({
      jsonrpc: "2.0" as const,
      id,
      method: "repo.agentRuntime.sessions.await",
      params: { repo: { repoId: "parked-wait" }, payload: { runtimeSessionIds: ["sess-parked"] } },
    });

  test(
    "a parked sessions.await is not counted as active request work and settles at teardown",
    { timeout: 5_000 },
    async () => {
      const started: string[] = [],
        settled: string[] = [],
        server = parkedAwaitServer({
          started: (method) => started.push(method),
          settled: (method) => settled.push(method),
        });
      try {
        await server.handle(helloRequest);
        const parked = server.handle(awaitRequest(2));
        await new Promise((resolve) => setImmediate(resolve));
        // Only hello is work: the parked wait observes external settlement, so counting it would pin a
        // superseded daemon resident for as long as any --wait client cares to watch.
        assert.deepEqual(started, ["protocol.hello"]);
        assert.deepEqual(settled, ["protocol.hello"]);
        server.close();
        // Teardown settles the parked wait with silence: no reply frame, because the transport close is
        // the answer and the client re-issues this idempotent read after reconnecting.
        assert.equal(await parked, undefined);
        assert.deepEqual(
          settled,
          ["protocol.hello"],
          "an abandoned wait is not work, so it never settles as a request",
        );
      } finally {
        server.close();
      }
    },
  );

  test(
    "a parked sessions.await is abandoned when the connection that asked for it closes",
    { timeout: 5_000 },
    async () => {
      const connection = new AbortController(),
        started: string[] = [],
        server = parkedAwaitServer({
          connectionSignal: connection.signal,
          started: (method) => started.push(method),
          settled: () => undefined,
        });
      try {
        await server.handle(helloRequest);
        const parked = server.handle(awaitRequest(2));
        await new Promise((resolve) => setImmediate(resolve));
        connection.abort();
        assert.equal(await parked, undefined, "a closed connection settles the parked wait without a reply");
        assert.deepEqual(started, ["protocol.hello"]);
      } finally {
        server.close();
      }
    },
  );

  test("an abandoned parked wait never writes a late reply after its read settles", { timeout: 5_000 }, async () => {
    const connection = new AbortController();
    let resolveRead!: (value: unknown) => void;
    const read = new Promise<unknown>((resolve) => {
      resolveRead = resolve;
    });
    const server = createJsonRpcProtocolServer({
      host: {
        awaitRuntimeSessions: () => read,
        status: () => ({ daemonId: "parked-wait", pid: process.pid, repos: [] }),
      } as never as DaemonHost,
      build: { commit: null },
      authContext: { transportKind: "unix-socket", connectionSignal: connection.signal },
      emit: async () => undefined,
    });
    try {
      await server.handle(helloRequest);
      let writes = 0;
      const parked = server.handle(awaitRequest(2), {
        writeResponse: () => {
          writes += 1;
          return 1;
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      connection.abort();
      assert.equal(await parked, undefined);
      resolveRead({ sessions: [] });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(writes, 0, "a reply after abandonment must not reach the transport");
    } finally {
      server.close();
    }
  });

  test(
    "a bounded observe.tail request counts as active work while it is being served",
    { timeout: 5_000 },
    async () => {
      const started: string[] = [],
        settled: string[] = [],
        server = parkedAwaitServer({
          started: (method) => started.push(method),
          settled: (method) => settled.push(method),
        });
      try {
        await server.handle(helloRequest);
        const tailResponse = await server.handle({
          jsonrpc: "2.0",
          id: 2,
          method: "observe.tail",
          params: { repo: { repoId: "parked-wait" }, payload: { kind: "lifecycle", direction: "history" } },
        });
        assert.ok(tailResponse?.result?.ok);
        // Each polling RPC is finite work; only the truly parked wait bypasses the drain counter.
        assert.deepEqual(started, ["protocol.hello", "observe.tail"]);
        assert.deepEqual(settled, ["protocol.hello", "observe.tail"]);
      } finally {
        server.close();
      }
    },
  );

  for (const boundary of ["server", "connection"] as const) {
    test(`hello holds one work reservation until the ${boundary} closes`, async () => {
      const connection = new AbortController(),
        started: string[] = [],
        settled: string[] = [],
        server = parkedAwaitServer({
          connectionSignal: connection.signal,
          started: (method) => started.push(method),
          settled: (method) => settled.push(method),
        });
      try {
        await server.handle(helloRequest);
        await server.handle({ ...helloRequest, id: 2 });
        assert.deepEqual(started, ["protocol.hello"], "repeated hello does not multiply the reservation");
        assert.deepEqual(settled, [], "the next request has not reached the server yet");
        if (boundary === "server") server.close();
        else connection.abort();
        assert.deepEqual(settled, ["protocol.hello"], "abandonment releases the pending exchange");
        server.close();
        assert.deepEqual(settled, ["protocol.hello"], "teardown must not release it twice");
      } finally {
        server.close();
      }
    });
  }

  test("hello transfers its reservation to request work before releasing it", async () => {
    let active = 0;
    const counts: number[] = [],
      server = parkedAwaitServer({
        started: () => counts.push(++active),
        settled: () => counts.push(--active),
      });
    try {
      await server.handle(helloRequest);
      await server.handle({ jsonrpc: "2.0", id: 2, method: "daemon.status", params: {} });
      assert.deepEqual(counts, [1, 2, 1, 0]);
      server.close();
      assert.equal(active, 0);
    } finally {
      server.close();
    }
  });

  test("an incompatible hello releases request work without waiting for disconnect", async () => {
    const started: string[] = [],
      settled: string[] = [],
      server = parkedAwaitServer({
        started: (method) => started.push(method),
        settled: (method) => settled.push(method),
      });
    try {
      const response = await server.handle({ ...helloRequest, params: { protocolVersion: "incompatible" } });
      assert.equal(response?.result?.ok, false);
      assert.deepEqual(started, ["protocol.hello"]);
      assert.deepEqual(settled, ["protocol.hello"]);
    } finally {
      server.close();
    }
  });
});
