// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import {
  classifyTextualArtifactPath,
  resolveHarnessLayout,
  serializeEventHead,
  serializePersistedCanonicalEvent,
  sha256Text,
} from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";

import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { policyTestRealm, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const ciBin = mkdtempSync(path.join(tmpdir(), "ha-submit-ci-bin-"));
const originalPath = process.env.PATH;
before(() => {
  writeProviderExecutable(
    path.join(ciBin, "gh"),
    'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
  );
  process.env.PATH = `${ciBin}${path.delimiter}${originalPath ?? ""}`;
});
after(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  removeTempRepository(ciBin);
});

function writeReviewReport(rootDir: string, packagePath: unknown, reviewId: string, body?: string): string {
  const stem = reviewId.startsWith("review-") ? reviewId.slice("review-".length) : reviewId,
    report = path.join(rootDir, "harness", String(packagePath), "artifacts", "reports", `${stem}.md`);
  mkdirSync(path.dirname(report), { recursive: true });
  writeFileSync(report, body ?? `# Review ${reviewId}\n\nIndependent review findings recorded.\n`);
  return report;
}

function writeCloseout(rootDir: string, packagePath: unknown): void {
  writeFileSync(
    path.join(rootDir, "harness", String(packagePath), "closeout.md"),
    `# Closeout\n\n## Summary\n\nDelivery ${git(rootDir, "rev-parse", "fixture-delivery")} is ready.\n\n` +
      "## Verification\n\nIntegration assertions exercise the lifecycle refusals.\n\n" +
      "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nShared lifecycle authorization.\n",
  );
}

const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;
function initRepo(rootDir: string): void {
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "RepoCell Test");
  git(rootDir, "config", "user.email", "repo-cell@example.invalid");
  git(rootDir, "config", "gc.auto", "0");
  git(rootDir, "config", "maintenance.auto", "false");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
  writeFileSync(path.join(rootDir, "README.md"), "# Lifecycle fixture delivery\n");
  git(rootDir, "add", "README.md");
  git(rootDir, "commit", "--quiet", "-m", "fixture delivery");
  git(rootDir, "tag", "fixture-delivery");
}

function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("only the task owner can consent to a changes_requested review, and override needs its rationale", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-owner-review-override-")),
    repoId = workspaceId("owner-review-override"),
    taskId = "task-owner-review-override",
    executionId = "execution-owner-review-override",
    secondExecutionId = "execution-owner-review-override-2",
    ownerBinding = withPolicyGroup({ actor, source: "local" as const }, "maintainer"),
    reviewer = withPolicyGroup(
      {
        actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "arbiter" } },
        source: "local" as const,
      },
      "maintainer",
    );
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "owner-review-override" });
    const store = () => makeTaskEventReader({ repoId, rootDir }),
      created = await cell.run({ kind: "task-create", taskId, title: "Owner review override" }, ownerBinding);
    await waitForFixturePublication(cell, created.opId, ownerBinding);
    await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, ownerBinding),
    );
    await cell.run({ kind: "task-start", taskId, executionId }, ownerBinding);
    writeCloseout(rootDir, (created as Record<string, unknown>).packagePath);
    assert.equal((await cell.run({ kind: "task-submit", taskId, executionId }, ownerBinding)).outcome, "applied");

    writeFileSync(
      path.join(rootDir, "review-changes.json"),
      JSON.stringify({
        verdict: "changes_requested",
        reason: "Exercise a second implementation round.",
        evidenceChecked: ["first-round receipt"],
        findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, (created as Record<string, unknown>).packagePath, "review-selection-r1");
    const returned = await cell.run(
      {
        kind: "task-review-execution",
        taskId,
        executionId,
        reviewId: "review-selection-r1",
        fromFile: "review-changes.json",
      },
      reviewer,
    );
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
    const returnedEvent = store().readEvent(String(returned.opId));
    if (returnedEvent?.type !== "review_recorded") throw new Error("returned review event missing");
    // Below the budget the verdict itself reopens the round: one write, closed cut, new iteration.
    assert.equal(returnedEvent.payload.execution.state, "changes_requested");
    assert.equal(returnedEvent.payload.task.status, "active");
    assert.equal(returnedEvent.payload.task.iteration, 1);

    await cell.run({ kind: "task-start", taskId, executionId: secondExecutionId }, ownerBinding);
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-respond-review",
            taskId,
            executionId: secondExecutionId,
            jsonInput: JSON.stringify({
              responses: [
                {
                  reviewId: "review-selection-r1",
                  findingId: "fixture-finding",
                  disposition: "adopt",
                  rationale: "The second cut addresses the blocking review finding.",
                },
              ],
            }),
          },
          ownerBinding,
        )
      ).outcome,
      "applied",
    );
    writeCloseout(rootDir, (created as Record<string, unknown>).packagePath);
    assert.equal(
      (await cell.run({ kind: "task-submit", taskId, executionId: secondExecutionId }, ownerBinding)).outcome,
      "applied",
    );

    // The transition guards make a second concurrent submitted execution unreachable, so ambiguity
    // cannot be constructed through the lifecycle: starting is refused while a submitted cut exists.
    const refusedStart = await cell.run({ kind: "task-start", taskId, executionId: "exec-selection-r3" }, ownerBinding);
    assert.equal(refusedStart.outcome, "op_rejected", JSON.stringify(refusedStart));
    assert.equal(refusedStart.code, "invalid_transition", JSON.stringify(refusedStart));

    writeFileSync(
      path.join(rootDir, "review-approved.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Second round passes.",
        evidenceChecked: ["second round"],
        findings: [],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, (created as Record<string, unknown>).packagePath, "review-selection-r2");
    const reviewed = await cell.run(
      {
        kind: "task-review-execution",
        taskId,
        reviewId: "review-selection-r2",
        fromFile: "review-approved.json",
      },
      reviewer,
    );
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    const reviewedEvent = store().readEvent(String(reviewed.opId));
    if (reviewedEvent?.type !== "review_recorded") throw new Error("second review event missing");
    assert.equal(reviewedEvent.payload.review.executionId, secondExecutionId);
    assert.equal(reviewedEvent.payload.review.iteration, 1);

    // An approved cut stays at the gate: the manual return retired with the automatic loop, so
    // the owner's lanes are consent (or supersede) only.
    assert.equal(reviewedEvent.payload.task.status, "in_review");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("review-execution without --execution-id names the resubmission command while no submitted execution exists", async () => {
  const rootDir = workspace("selection-empty"),
    taskId = "task-selection-empty",
    firstExecutionId = "exec-selection-empty",
    owner = binding("selection-empty-owner"),
    reviewer = withPolicyGroup(binding("selection-empty-reviewer"), "maintainer");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cell = await openRepoCell({
      repoId: workspaceId("selection-empty"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "selection-empty",
    });
    const created = await cell.run({ kind: "task-create", taskId, title: "Selection empty" }, owner);
    await waitForFixturePublication(cell, created.opId, owner);
    await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
    );
    await cell.run({ kind: "task-start", taskId, executionId: firstExecutionId }, owner);
    writeCloseout(rootDir, (created as Record<string, unknown>).packagePath);
    assert.equal(
      (await cell.run({ kind: "task-submit", taskId, executionId: firstExecutionId }, owner)).outcome,
      "applied",
    );

    writeFileSync(
      path.join(rootDir, "review-changes.json"),
      JSON.stringify({
        verdict: "changes_requested",
        reason: "Return to implementation before any resubmission.",
        evidenceChecked: ["first-round receipt"],
        findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, (created as Record<string, unknown>).packagePath, "review-selection-empty");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-review-execution",
            taskId,
            executionId: firstExecutionId,
            reviewId: "review-selection-empty",
            fromFile: "review-changes.json",
          },
          reviewer,
        )
      ).outcome,
      "applied",
    );

    writeFileSync(
      path.join(rootDir, "review-approved.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "No cut to review yet.",
        evidenceChecked: ["none"],
        findings: [],
        resolutions: [],
      }),
    );
    const rejected = await cell.run(
      { kind: "task-review-execution", taskId, reviewId: "review-selection-early", fromFile: "review-approved.json" },
      reviewer,
    );
    assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
    assert.equal(rejected.code, "invalid_command", JSON.stringify(rejected));
    assert.match(String(rejected.rejectionExplanation), /ha task show/u);
    assert.match(String(rejected.rejectionExplanation), /ha task submit/u);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("review-execution and review-consent require a substantive physical report on disk", async () => {
  const rootDir = workspace("physical-report"),
    taskId = "task-physical-report",
    executionId = "exec-physical-report",
    owner = binding("physical-owner"),
    reviewer = withPolicyGroup(binding("physical-reviewer"), "maintainer");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cell = await openRepoCell({
      repoId: workspaceId("physical-report"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "physical-report",
    });
    const created = await cell.run({ kind: "task-create", taskId, title: "Physical report" }, owner);
    await waitForFixturePublication(cell, created.opId, owner);
    const packagePath = (created as Record<string, unknown>).packagePath;
    await realizeTaskPlanFixture(rootDir, String(packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
    );
    await cell.run({ kind: "task-start", taskId, executionId }, owner);
    writeCloseout(rootDir, packagePath);
    assert.equal((await cell.run({ kind: "task-submit", taskId, executionId }, owner)).outcome, "applied");

    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Independent review passed.",
        evidenceChecked: ["tests"],
        findings: [],
        resolutions: [],
      }),
    );
    const record = (reviewId: string, extra: Record<string, unknown> = { fromFile: "review.json" }) =>
      cell!.run(
        { kind: "task-review-execution", taskId, executionId, reviewId, ...extra } as never,
        reviewer,
      ) as Promise<Record<string, unknown>>;
    const consent = (reviewId: string) =>
      cell!.run({ kind: "task-review-consent", taskId, executionId, reviewId }, owner) as Promise<
        Record<string, unknown>
      >;

    // No landed report: the record itself is refused, whether the packet arrives by file or by
    // in-memory JSON injection.
    const absent = await record("review-absent");
    assert.deepEqual(
      { outcome: absent.outcome, code: absent.code },
      { outcome: "op_rejected", code: "review_report_missing" },
      JSON.stringify(absent),
    );
    assert.match(String(absent.rejectionExplanation), /artifacts\/reports\/absent\.md/u);
    const injected = await record("review-injected", {
      jsonInput: JSON.stringify({
        verdict: "approved",
        reason: "injected",
        evidenceChecked: ["none"],
        findings: [],
        resolutions: [],
      }),
    });
    assert.deepEqual(
      { outcome: injected.outcome, code: injected.code },
      { outcome: "op_rejected", code: "review_report_missing" },
      JSON.stringify(injected),
    );

    // An empty report and a crash-output placeholder are invalid, not missing.
    writeReviewReport(rootDir, packagePath, "review-empty", "");
    const empty = await record("review-empty");
    assert.deepEqual(
      { outcome: empty.outcome, code: empty.code },
      { outcome: "op_rejected", code: "review_report_invalid" },
      JSON.stringify(empty),
    );
    writeReviewReport(rootDir, packagePath, "review-crashed", "Connection error.\n");
    const crashed = await record("review-crashed");
    assert.deepEqual(
      { outcome: crashed.outcome, code: crashed.code },
      { outcome: "op_rejected", code: "review_report_invalid" },
      JSON.stringify(crashed),
    );

    // A canonical report must be a regular file. A symlink into a reviewer worktree would
    // disappear when that worktree is reclaimed and must never become the physical review
    // credential that completion or consent relies on.
    const reclaimedWorktree = mkdtempSync(path.join(tmpdir(), "ha-review-worktree-")),
      linkedReport = writeReviewReport(rootDir, packagePath, "review-symlink");
    writeFileSync(path.join(reclaimedWorktree, "review.md"), "# Review symlink\n\nFindings from a worktree.\n");
    rmSync(linkedReport);
    symlinkSync(path.join(reclaimedWorktree, "review.md"), linkedReport);
    const linked = await record("review-symlink");
    assert.deepEqual(
      { outcome: linked.outcome, code: linked.code },
      { outcome: "op_rejected", code: "review_report_invalid" },
      JSON.stringify(linked),
    );
    removeTempRepository(reclaimedWorktree);
    rmSync(linkedReport);
    writeReviewReport(rootDir, packagePath, "review-symlink");
    const regular = await record("review-symlink");
    assert.equal(regular.outcome, "applied", JSON.stringify(regular));

    // A substantive report records cleanly.
    const reportPath = writeReviewReport(rootDir, packagePath, "review-landed");
    const landed = await record("review-landed");
    assert.equal(landed.outcome, "applied", JSON.stringify(landed));

    // Consent re-verifies the physical report: deleting or degrading it after the record blocks signing.
    rmSync(reportPath);
    const missing = await consent("review-landed");
    assert.deepEqual(
      { outcome: missing.outcome, code: missing.code },
      { outcome: "op_rejected", code: "review_report_missing" },
      JSON.stringify(missing),
    );
    writeReviewReport(rootDir, packagePath, "review-landed", "turn.failed: rate_limit\n");
    const degraded = await consent("review-landed");
    assert.deepEqual(
      { outcome: degraded.outcome, code: degraded.code },
      { outcome: "op_rejected", code: "review_report_invalid" },
      JSON.stringify(degraded),
    );
    writeReviewReport(rootDir, packagePath, "review-landed");
    // A findingId belonged to the retired per-finding settlement surface; consent must refuse it
    // instead of silently deriving the same consent identity from a stale field.
    const staleFinding = await cell!.run(
      {
        kind: "task-review-consent",
        taskId,
        executionId,
        reviewId: "review-landed",
        findingId: "fixture-finding",
      } as never,
      owner,
    );
    assert.deepEqual(
      { outcome: staleFinding.outcome, code: staleFinding.code },
      { outcome: "op_rejected", code: "invalid_command" },
      JSON.stringify(staleFinding),
    );
    assert.equal((await consent("review-landed")).outcome, "applied");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("review-consent reads a ledger report when authored-tree materialization is off", async () => {
  const rootDir = workspace("canonical-report"),
    repoId = workspaceId("canonical-report"),
    taskId = "task-canonical-report",
    executionId = "exec-canonical-report",
    owner = binding("canonical-owner"),
    reviewer = withPolicyGroup(
      {
        actor: { principal: { personId: "person-canonical-reviewer" }, executor: null },
        source: "local" as const,
      },
      "maintainer",
    );
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "canonical-report",
    });
    const created = await cell.run({ kind: "task-create", taskId, title: "Canonical report" }, owner);
    await waitForFixturePublication(cell, created.opId, owner);
    const packagePath = String((created as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
    );
    assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, owner)).outcome, "applied");
    // Lands an invalid report in the ledger while the lease can still publish artifacts.
    // Consent later deletes the disk copy and must still reject the ledger body.
    const degraded = await cell.run(
      {
        kind: "task-artifact-add",
        taskId,
        content: "turn.failed: rate_limit\n",
        destination: "reports/degraded.md",
      },
      owner,
    );
    assert.equal(degraded.outcome, "applied", JSON.stringify(degraded));
    writeCloseout(rootDir, packagePath);
    const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, owner);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForFixturePublication(cell, submitted.opId, owner);
    await cell.close();
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "canonical-report",
      storage: { nodeTaskMaterializationPolicy: "none" },
    });

    const report = `${packagePath}/artifacts/reports/canonical.md`,
      body = "# Canonical review\n\nThe submitted cut was checked against the ledger copy.\n",
      ref = "doc-sync-claims/0123456789abcdef0123456789abcdef",
      claim = path.join(resolveHarnessLayout(canonicalRoot(rootDir)).localRoot, ...ref.split("/")),
      classification = classifyTextualArtifactPath(report);
    assert.ok(classification);
    mkdirSync(path.dirname(claim), { recursive: true });
    writeFileSync(claim, body);
    const recorded = await cell.run(
      {
        kind: "task-review-execution",
        taskId,
        executionId,
        reviewId: "review-canonical",
        verdict: "approved",
        reason: "The ledger copy is the review credential.",
        evidenceChecked: ["ledger report"],
        findings: [],
        resolutions: [],
        docChanges: [
          {
            path: report,
            baseBlobSha256: null,
            policyId: classification.policyId,
            candidate: {
              ref,
              sha256: sha256Text(body),
              size: Buffer.byteLength(body),
              mediaType: "text/markdown",
            },
          },
        ],
        mirrorBaseCut: mirrorCut(repoId, rootDir),
      },
      reviewer,
    );
    assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));
    const authoredReport = path.join(resolveHarnessLayout(canonicalRoot(rootDir)).authoredRoot, ...report.split("/"));
    assert.equal(existsSync(authoredReport), false, "none policy must not materialize the carried report");

    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Independent review passed.",
        evidenceChecked: ["tests"],
        findings: [],
        resolutions: [],
      }),
    );
    // The ledger still holds the degraded artifact body. A valid disk file lets the record
    // succeed without publishing a replacement; deleting it leaves consent on that body.
    const degradedPath = writeReviewReport(rootDir, packagePath, "review-degraded");
    const degradedReview = await cell.run(
      {
        kind: "task-review-execution",
        taskId,
        executionId,
        reviewId: "review-degraded",
        fromFile: "review.json",
      },
      reviewer,
    );
    assert.equal(degradedReview.outcome, "applied", JSON.stringify(degradedReview));
    rmSync(degradedPath);
    const unledgered = writeReviewReport(rootDir, packagePath, "review-unledgered");
    const diskOnly = await cell.run(
      {
        kind: "task-review-execution",
        taskId,
        executionId,
        reviewId: "review-unledgered",
        fromFile: "review.json",
      },
      reviewer,
    );
    assert.equal(diskOnly.outcome, "applied", JSON.stringify(diskOnly));
    rmSync(unledgered);

    const invalid = await cell.run(
      { kind: "task-review-consent", taskId, executionId, reviewId: "review-degraded" },
      owner,
    );
    assert.deepEqual(
      { outcome: invalid.outcome, code: invalid.code },
      { outcome: "op_rejected", code: "review_report_invalid" },
      JSON.stringify(invalid),
    );
    const missing = await cell.run(
      { kind: "task-review-consent", taskId, executionId, reviewId: "review-unledgered" },
      owner,
    );
    assert.deepEqual(
      { outcome: missing.outcome, code: missing.code },
      { outcome: "op_rejected", code: "review_report_missing" },
      JSON.stringify(missing),
    );
    assert.equal(
      (await cell.run({ kind: "task-review-consent", taskId, executionId, reviewId: "review-canonical" }, owner))
        .outcome,
      "applied",
    );
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

// dec_DD232DD28712672DE20E7D19DE CH1: authenticated remote-edge personal sessions complete owner
// review-consent; agent sessions and unscoped clients are refused with edge-executable guidance.
test("remote-edge personal session completes review-consent while agent and unscoped sessions are refused without center-machine hints", async () => {
  const rootDir = workspace("edge-owner-consent"),
    repoId = workspaceId("edge-owner-consent"),
    taskId = "task_801b0591c46c00d5d54d48756a",
    executionId = "exe_12b8886808a85a3bde2e77d149",
    reviewId = "review-dispatch_fbb0b0ed411da78331970d5d",
    nodeId = "abfb4d23",
    localWorker = binding("edge-consent-worker"),
    reviewer = withPolicyGroup(
      {
        actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "arbiter" } },
        source: "local" as const,
      },
      "maintainer",
    ),
    edgeOwnerBase = withPolicyGroup(
      {
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: { kind: "node" as const, nodeId },
      },
      "admin",
    );
  policyTestRealm.keycloak.node(nodeId, "person-owner");
  policyTestRealm.keycloak.interactiveSession(
    "person-owner",
    nodeId,
    policyTestRealm.url,
    edgeOwnerBase.keycloakAuthorization.session.accessToken,
    `harness-node-${nodeId}`,
    "openid profile email offline_access consent",
  );
  const edgeSession = (azp: string | undefined, scopes: readonly string[]) => ({
    ...edgeOwnerBase,
    keycloakAuthorization: {
      ...edgeOwnerBase.keycloakAuthorization,
      session: {
        ...edgeOwnerBase.keycloakAuthorization.session,
        ...(azp ? { azp } : {}),
        scopes,
      },
    },
  });
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "edge-owner-consent" });
    const created = await cell.run({ kind: "task-create", taskId, title: "Edge owner review consent" }, localWorker);
    await waitForFixturePublication(cell, created.opId, localWorker);
    const packagePath = String((created as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, localWorker),
    );
    await cell.run({ kind: "task-start", taskId, executionId }, localWorker);
    writeCloseout(rootDir, packagePath);
    assert.equal((await cell.run({ kind: "task-submit", taskId, executionId }, localWorker)).outcome, "applied");
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Independent review passed.",
        evidenceChecked: ["tests"],
        findings: [],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, packagePath, reviewId);
    assert.equal(
      (
        await cell.run(
          { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" },
          reviewer,
        )
      ).outcome,
      "applied",
    );

    const consentAction = { kind: "task-review-consent", taskId, executionId, reviewId } as const;

    // 1. Negative case: stale edge personal session (before consent scope was attached) is refused
    //    with edge-executable re-login guidance and never tells the owner to use the center machine.
    const staleEdge = await cell.run(
      consentAction,
      edgeSession(`harness-node-${nodeId}`, ["openid", "profile", "email", "offline_access"]),
    );
    assert.equal(staleEdge.outcome, "op_rejected", JSON.stringify(staleEdge));
    assert.equal(staleEdge.code, "human_confirmation_required", JSON.stringify(staleEdge));
    assert.doesNotMatch(String(staleEdge.rejectionExplanation), /center machine|on the center|canonical checkout/iu);
    assert.doesNotMatch(String(staleEdge.rejectionExplanation), /does not grant consent scope/iu);
    assert.match(String(staleEdge.rejectionExplanation), /ha bootstrap --operation login/u);
    assert.deepEqual(staleEdge.nextActions, [
      "ha bootstrap --operation login",
      `ha task review-consent ${taskId} --execution-id ${executionId} --review-id ${reviewId}`,
    ]);
    assert.doesNotMatch(String(staleEdge.diagnostic?.expectation), /center machine|on the center|canonical checkout/iu);
    assert.match(String(staleEdge.diagnostic?.expectation), /ha bootstrap --operation login/u);

    // 2. Negative case: agent runtime execution credential cannot consent on behalf of the owner.
    const agentPrincipal = {
      personId: "person-owner",
      repoId,
      runtimeSessionId: "runtime_agent_edge",
      dispatchId: "dispatch_agent_edge",
      taskId,
      executionId,
      role: "implementation" as const,
      source: { kind: "node" as const, nodeId },
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    await policyTestRealm.keycloak.fetch(`${policyTestRealm.url}/admin/realms/harness/clients`, {
      method: "POST",
      headers: { authorization: "Bearer center-token", "content-type": "application/json" },
      body: JSON.stringify({
        clientId: `harness-execution-${agentPrincipal.dispatchId}`,
        enabled: true,
        serviceAccountsEnabled: true,
        fullScopeAllowed: false,
        attributes: { harness_execution_principal: JSON.stringify(agentPrincipal) },
      }),
    });
    const agentRefused = await cell.run(consentAction, {
      ...edgeSession(`harness-node-${nodeId}`, ["openid", "profile", "email", "offline_access", "consent"]),
      actor: { principal: { personId: "person-owner" }, executor: null },
      executionPrincipal: agentPrincipal,
    });
    assert.equal(agentRefused.outcome, "op_rejected", JSON.stringify(agentRefused));
    assert.equal(agentRefused.code, "execution_credential_rejected", JSON.stringify(agentRefused));
    assert.doesNotMatch(String(agentRefused.rejectionExplanation), /center machine|on the center|canonical checkout/iu);

    // 3. Positive case: authenticated remote-edge personal session with consent scope completes consent.
    const consented = await cell.run(
      consentAction,
      edgeSession(`harness-node-${nodeId}`, ["openid", "profile", "email", "offline_access", "consent"]),
    );
    assert.equal(consented.outcome, "applied", JSON.stringify(consented));
    const consentEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(String(consented.opId));
    assert.equal(consentEvent?.type, "review_consent_recorded");
    if (consentEvent?.type === "review_consent_recorded") {
      assert.deepEqual(consentEvent.payload.consent.source, { kind: "node", nodeId });
      assert.deepEqual(consentEvent.payload.consent.actor, {
        principal: { personId: "person-owner" },
        executor: null,
      });
      assert.equal(consentEvent.payload.azp, `harness-node-${nodeId}`);
    }
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

// dec_DD232DD28712672DE20E7D19DE CH1 + dec_659E15CF: edge-node execution consented by an edge
// personal session succeeds even when an N-1 edge build carries dirty unleased docChanges;
// the carried docs are recycled without publishing, and agent/unscoped controls remain strict.
test("edge personal session consents an edge-node execution even when N-1 edge attaches dirty docChanges", async () => {
  const rootDir = workspace("edge-node-exec-consent"),
    repoId = workspaceId("edge-node-exec-consent"),
    taskId = "task_edge_node_exec_consent",
    executionId = "exe_edge_node_exec_consent",
    reviewId = "review-dispatch_edge_node_exec",
    nodeId = "abfb4d23-8398-4132-a0c5-561d85e269a2",
    localSetup = binding("edge-node-exec-setup"),
    edgeWorker = withPolicyGroup(
      {
        actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "edge-worker" } },
        source: { kind: "node" as const, nodeId },
      },
      "admin",
    ),
    edgeReviewer = withPolicyGroup(
      {
        actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "arbiter" } },
        source: { kind: "node" as const, nodeId },
      },
      "maintainer",
    ),
    edgeOwnerBase = withPolicyGroup(
      {
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: { kind: "node" as const, nodeId },
      },
      "admin",
    );
  policyTestRealm.keycloak.node(nodeId, "person-owner");
  policyTestRealm.keycloak.interactiveSession(
    "person-owner",
    nodeId,
    policyTestRealm.url,
    edgeOwnerBase.keycloakAuthorization.session.accessToken,
    `harness-node-${nodeId}`,
    "openid profile email offline_access consent",
  );
  const edgeSession = (scopes: readonly string[]) => ({
    ...edgeOwnerBase,
    keycloakAuthorization: {
      ...edgeOwnerBase.keycloakAuthorization,
      session: {
        ...edgeOwnerBase.keycloakAuthorization.session,
        azp: `harness-node-${nodeId}`,
        scopes,
      },
    },
  });
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "edge-node-exec-consent" });
    const created = await cell.run({ kind: "task-create", taskId, title: "Edge node execution consent" }, edgeWorker);
    await waitForFixturePublication(cell, created.opId, edgeWorker);
    const packagePath = String((created as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, localSetup),
    );
    assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, edgeWorker)).outcome, "applied");
    const startedEvent = makeTaskEventReader({ repoId, rootDir })
      .read()
      .events.find(
        (event) => event.type === "execution_started" && event.payload.execution.executionId === executionId,
      );
    assert.equal(startedEvent?.type, "execution_started");
    if (startedEvent?.type === "execution_started") {
      assert.deepEqual(startedEvent.payload.lease.source, { kind: "node", nodeId });
    }
    writeCloseout(rootDir, packagePath);
    const closeoutSubmitted = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/closeout.md`] }, localSetup);
    assert.equal(closeoutSubmitted.outcome, "applied", JSON.stringify(closeoutSubmitted));
    const submitted = await cell.run(
      { kind: "task-submit", taskId, executionId, commitSha: git(rootDir, "rev-parse", "fixture-delivery") },
      edgeWorker,
    );
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Edge execution review passed.",
        evidenceChecked: ["tests"],
        findings: [],
        resolutions: [],
      }),
    );
    writeReviewReport(rootDir, packagePath, reviewId);
    assert.equal(
      (
        await cell.run(
          { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" },
          edgeReviewer,
        )
      ).outcome,
      "applied",
    );

    const stageDirtyDoc = (suffix: string) => {
      const logical = `${packagePath}/artifacts/reports/dirty-${suffix}.md`,
        body = `# Dirty edge file ${suffix}\n\nMust never be committed by review-consent.\n`,
        ref = `doc-sync-claims/0123456789abcdef0123456789abc${suffix}`,
        claimFile = path.join(resolveHarnessLayout(canonicalRoot(rootDir)).localRoot, ...ref.split("/")),
        classification = classifyTextualArtifactPath(logical);
      assert.ok(classification);
      mkdirSync(path.dirname(claimFile), { recursive: true });
      writeFileSync(claimFile, body);
      return {
        logical,
        claimFile,
        docChange: {
          path: logical,
          baseBlobSha256: null,
          policyId: classification.policyId,
          candidate: {
            ref,
            sha256: sha256Text(body),
            size: Buffer.byteLength(body),
            mediaType: "text/markdown",
          },
        },
      };
    };

    // Negative control 1: agent execution credential carrying docChanges is still rejected.
    const agentPrincipal = {
      personId: "person-owner",
      repoId,
      runtimeSessionId: "runtime_agent_n1_consent",
      dispatchId: "dispatch_agent_n1_consent",
      taskId,
      executionId,
      role: "implementation" as const,
      source: { kind: "node" as const, nodeId },
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    await policyTestRealm.keycloak.fetch(`${policyTestRealm.url}/admin/realms/harness/clients`, {
      method: "POST",
      headers: { authorization: "Bearer center-token", "content-type": "application/json" },
      body: JSON.stringify({
        clientId: `harness-execution-${agentPrincipal.dispatchId}`,
        enabled: true,
        serviceAccountsEnabled: true,
        fullScopeAllowed: false,
        attributes: { harness_execution_principal: JSON.stringify(agentPrincipal) },
      }),
    });
    const agentDirty = stageDirtyDoc("001");
    const agentRefused = await cell.run(
      {
        kind: "task-review-consent",
        taskId,
        executionId,
        reviewId,
        docChanges: [agentDirty.docChange],
        mirrorBaseCut: mirrorCut(repoId, rootDir),
      } as never,
      {
        ...edgeSession(["openid", "profile", "email", "offline_access", "consent"]),
        executionPrincipal: agentPrincipal,
      },
    );
    assert.equal(agentRefused.outcome, "op_rejected", JSON.stringify(agentRefused));
    assert.equal(agentRefused.code, "execution_credential_rejected", JSON.stringify(agentRefused));

    // Negative control 2: unscoped personal session carrying docChanges still fails human_confirmation_required.
    const unscopedDirty = stageDirtyDoc("002");
    const unscopedRefused = await cell.run(
      {
        kind: "task-review-consent",
        taskId,
        executionId,
        reviewId,
        docChanges: [unscopedDirty.docChange],
        mirrorBaseCut: mirrorCut(repoId, rootDir),
      } as never,
      edgeSession(["openid", "profile", "email", "offline_access"]),
    );
    assert.equal(unscopedRefused.outcome, "op_rejected", JSON.stringify(unscopedRefused));
    assert.equal(unscopedRefused.code, "human_confirmation_required", JSON.stringify(unscopedRefused));

    // Positive case: authenticated edge personal session with consent scope completes consent
    // on the node-sourced execution even when N-1 edge attached dirty docChanges; claims are
    // recycled and the dirty file is never published to the ledger.
    const ownerDirty = stageDirtyDoc("003");
    const consented = await cell.run(
      {
        kind: "task-review-consent",
        taskId,
        executionId,
        reviewId,
        docChanges: [ownerDirty.docChange],
        mirrorBaseCut: mirrorCut(repoId, rootDir),
      } as never,
      edgeSession(["openid", "profile", "email", "offline_access", "consent"]),
    );
    assert.equal(consented.outcome, "applied", JSON.stringify(consented));
    assert.equal(existsSync(ownerDirty.claimFile), false, "unused staged claim must be recycled");
    const consentEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(String(consented.opId));
    assert.equal(consentEvent?.type, "review_consent_recorded");
    if (consentEvent?.type === "review_consent_recorded") {
      assert.deepEqual(consentEvent.payload.consent.source, { kind: "node", nodeId });
      assert.deepEqual(consentEvent.payload.consent.actor, {
        principal: { personId: "person-owner" },
        executor: null,
      });
      assert.equal(consentEvent.payload.azp, `harness-node-${nodeId}`);
    }
    const show = await cell.run({ kind: "doc-show", path: ownerDirty.logical }, edgeWorker);
    assert.equal(show.outcome, "op_rejected", "carried dirty doc on review-consent must not be committed");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

function mirrorCut(repoId: string, rootDir: string) {
  const reader = makeTaskEventReader({ repoId, rootDir: canonicalRoot(rootDir) }),
    head = reader.readHead(),
    event = head ? reader.readEvent(head.opId) : null;
  if (!head || !event) throw new Error("fixture ledger has no head event");
  return {
    revision: event.workspaceRevision,
    headDigest: `sha256:${sha256Text(
      serializeEventHead({
        revision: event.workspaceRevision,
        opId: event.opId,
        eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}`,
      }),
    )}`,
  };
}

function binding(executorId: string) {
  return withPolicyGroup(
    {
      actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: executorId } },
      source: "local" as const,
    },
    "admin",
  );
}
function workspace(name: string): string {
  const rootDir = mkdtempSync(path.join(tmpdir(), `ha-review-selection-${name}-`));
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "Review Selection Test");
  git(rootDir, "config", "user.email", "review-selection@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  writeFileSync(path.join(rootDir, "README.md"), "# Lifecycle fixture delivery\n");
  git(rootDir, "add", "README.md");
  git(rootDir, "commit", "--quiet", "-m", "fixture delivery");
  git(rootDir, "tag", "fixture-delivery");
  return rootDir;
}
