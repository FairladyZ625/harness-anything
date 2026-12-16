import type { TestContext } from "node:test";
type CaseFn = (t: TestContext) => void | Promise<void>;
import assert from "node:assert/strict";
import { grantTestPolicyGroups, revokeTestPolicyActions, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  classifyTextualArtifactPath,
  serializeEventHead,
  serializePersistedCanonicalEvent,
  sha256Text,
  submissionDigest,
} from "@harness-anything/kernel";
import { dispatchStreamPath } from "../src/daemon-host/dispatch-stream.ts";
import { reviewerArtifactFiles } from "../src/daemon-host/reviewer-artifact-publication.ts";
import { oldDataCopyReceiptPath } from "../src/daemon-host/submit-old-data-copy.ts";
import { realizedDecisionBody } from "../../../tools/fixtures/task-plan.mjs";
import {
  executionId,
  fixture,
  owner,
  principal,
  reviewerExecutionBinding,
  taskId,
} from "./task-completion-review.fixture.ts";
import { makeDaemonCommandReceipt } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonActionResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

export const reviewDispatchTimeoutMs = process.platform === "win32" ? 120_000 : 45_000;

export const REWORK_REVIEWER_PERSON = "completion-rework-reviewer";

export const overGuiWire = (receipt: object) =>
  parseDaemonActionResult(
    "repo.decision.dispatchReview",
    makeDaemonCommandReceipt("decision-dispatch-review", receipt),
  );

export const reviewerActor = (runtimeSessionId: string) =>
  withPolicyGroup(
    {
      actor: {
        principal: owner.actor.principal,
        executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
      },
      source: "local" as const,
    },
    "admin",
  );

export type DispatchStep = {
  taskId: string;
  executionId?: string;
  dispatchId?: string;
  runtimeSessionId?: string;
  agentId?: string;
  instanceId?: string;
  outcome: string;
  error?: string;
};

export const dispatchesOf = (receipt: unknown): DispatchStep[] =>
  (receipt as Record<string, unknown>).dispatches as DispatchStep[];

export async function expectCoded(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    const receipt = (await promise) as Record<string, unknown>;
    assert.equal(receipt.code, code, JSON.stringify(receipt));
  } catch (error) {
    assert.equal((error as { code?: string }).code, code, String(error));
  }
}

export async function requestChanges(
  f: Awaited<ReturnType<typeof fixture>>,
  runtimeSessionId: string,
  reviewId: string,
) {
  grantTestPolicyGroups([REWORK_REVIEWER_PERSON], "admin");
  revokeTestPolicyActions(REWORK_REVIEWER_PERSON, "completion-review", ["runtime-spawn"]);
  const packet = `${f.packagePath}/artifacts/reports/${reviewId}.json`,
    report = `${f.packagePath}/artifacts/reports/${reviewId.replace(/^review-/u, "")}.md`;
  mkdirSync(path.dirname(path.join(f.root, "harness", packet)), { recursive: true });
  writeFileSync(path.join(f.root, "harness", report), `# Review ${reviewId}\n\nRework requested.\n`);
  writeFileSync(
    path.join(f.root, "harness", packet),
    JSON.stringify({
      verdict: "changes_requested",
      reason: "The submitted cut needs another pass.",
      evidenceChecked: ["closeout.md"],
      findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
      resolutions: [],
    }),
  );
  return f.cell().run(
    {
      kind: "task-review-execution",
      taskId,
      executionId,
      reviewId,
      fromFile: path.join(f.root, "harness", ...packet.split("/")),
    },
    withPolicyGroup(
      {
        actor: {
          principal: { personId: REWORK_REVIEWER_PERSON },
          executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
        },
        source: "local" as const,
      },
      "admin",
    ),
  );
}

export function writeOldDataCopyReceipt(root: string, packagePath: string, headCommit: string): void {
  const target = path.join(root, "harness", oldDataCopyReceiptPath(packagePath));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(
    target,
    JSON.stringify({
      schema: "old-data-copy-evidence/v1",
      at: "2026-11-09T00:00:00.000Z",
      ok: true,
      build: { headCommit },
      attach: { outcome: "terminal-record", record: { event: "repo_attach_completed" } },
      failures: [],
    }),
  );
}

export const case_01: CaseFn = async () => {
  const f = await fixture(false, true, false, false, true, {
    autoSubmit: false,
    closeoutProfile: "standard",
    create: { presetId: "standard-task" },
    guiDelivery: true,
    uniqueCut: true,
  });
  try {
    await f.install();
    await f.submit();
    assert.equal(f.launches.length, 1, "the submission dispatched one reviewer");
    const launched = f.launches[0]!,
      cwd = path.resolve(launched.cwd),
      workerPath = path.resolve(f.root, ".worktrees", taskId);
    assert.notEqual(
      cwd,
      workerPath,
      `the reviewer does not reuse the mutable task worktree: cwd=${cwd} worker=${workerPath}`,
    );
    assert.match(cwd, /[/\\]\.worktrees[/\\]\.review[/\\]/u);
    assert.notEqual(cwd, path.resolve(f.root), "the reviewer does not run in the canonical root");
    assert.equal(
      path.resolve(execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()),
      cwd,
    );
    // The incident shape: `ln -s /tmp/review-…/packages/cli packages/cli` with packages/cli
    // already present lands the link inside the current checkout. In the review worktree that
    // write stays local; the canonical checkout must gain nothing.
    const packageDir = path.join(cwd, "packages", "cli");
    mkdirSync(packageDir, { recursive: true });
    const linkTarget =
      process.platform === "win32"
        ? path.join(path.dirname(f.root), "review-e03b3e5c-delivery", "packages", "cli")
        : "/tmp/review-e03b3e5c-delivery/packages/cli";
    if (process.platform === "win32") mkdirSync(linkTarget, { recursive: true });
    symlinkSync(linkTarget, path.join(packageDir, "cli"), process.platform === "win32" ? "junction" : undefined);
    assert.equal(existsSync(path.join(f.root, "packages", "cli", "cli")), false);
    assert.doesNotMatch(
      execFileSync("git", ["-C", f.root, "status", "--porcelain"], { encoding: "utf8" }),
      /packages\//u,
      "the canonical checkout gains no package path",
    );
    // A workspace-write sandbox can only write inside the reviewer's own checkout. The mission
    // must therefore name the checkout's mirrored ledger copy (absolute, so registration does
    // not depend on the shell cwd), not the canonical authored root.
    const registration = [...launched.prompt.matchAll(/--from-file (\S+)/gu)].at(-1)?.[1]?.replace(/[.,;:]+$/u, "");
    assert.ok(registration, `review prompt must carry the assigned packet: ${launched.prompt}`);
    const registrationPath = path.resolve(registration);
    assert.ok(
      registrationPath.startsWith(`${cwd}${path.sep}`),
      `review prompt must name the writable checkout ${cwd}, not the canonical root: ${registration}`,
    );
    assert.equal(
      launched.prompt.includes(path.join(f.root, "harness", f.packagePath, "artifacts", "reports")),
      false,
      "the sandboxed reviewer must not be told to write the canonical authored root",
    );
    // The registration command must consume exactly the packet the mission assigned: write the
    // pair where the prompt pointed and register the dispatched cut from that absolute path.
    const missionReviewId = /--review-id (review-[A-Za-z0-9._-]+)/u.exec(launched.prompt)?.[1],
      missionDispatchId = missionReviewId?.slice("review-".length),
      dispatched = f
        .events()
        .findLast(
          (event) =>
            event.type === "runtime_dispatch_requested" &&
            event.payload.role === "reviewer" &&
            event.payload.dispatchId === missionDispatchId,
        );
    assert.ok(missionReviewId && missionDispatchId, `review prompt must carry its registration id: ${launched.prompt}`);
    assert.ok(dispatched?.type === "runtime_dispatch_requested");
    assert.equal(path.basename(registrationPath), `${missionDispatchId}.json`);
    const execution = String(dispatched.payload.executionId),
      dispatchId = missionDispatchId,
      runtimeSessionId = String(dispatched.payload.runtimeSessionId),
      reviewId = missionReviewId,
      outsideRoot = path.join(tmpdir(), `ha-review-outside-${String(process.pid)}`),
      outsidePacket = path.join(outsideRoot, ...f.packagePath.split("/"), "artifacts", "reports", `${dispatchId}.json`);
    mkdirSync(path.dirname(outsidePacket), { recursive: true });
    writeFileSync(outsidePacket, "{}");
    // Negative control: the right dispatch identity does not make a packet outside the workspace
    // readable. Registration still refuses to consume a path the sandbox could never write.
    await expectCoded(
      f
        .cell()
        .run(
          { kind: "task-review-execution", taskId, executionId: execution, reviewId, fromFile: outsidePacket },
          reviewerActor(runtimeSessionId),
        ),
      "invalid_command",
    );
    removeTempRepository(outsideRoot);
    const reportPath = registrationPath.replace(/\.json$/u, ".md"),
      missionPair = reviewerArtifactFiles({
        rootDir: f.root,
        packagePath: f.packagePath,
        dispatchId,
        fromFile: registrationPath,
      });
    assert.ok(missionPair, `mission pair must resolve inside ${f.root} (reviewer cwd ${cwd}): ${registrationPath}`);
    assert.equal(missionPair.reportAbsolute, reportPath);
    mkdirSync(path.dirname(registrationPath), { recursive: true });
    writeFileSync(reportPath, "# Review\n\nThe frozen cut was inspected in the review checkout.\n");
    writeFileSync(
      registrationPath,
      JSON.stringify({
        verdict: "approved",
        reason: "The frozen submitted cut matches its task contract.",
        evidenceChecked: ["closeout.md", "task-contract.json"],
        findings: [],
        resolutions: [],
      }),
    );
    const registered = await f.cell().run(
      {
        kind: "task-review-execution",
        taskId,
        executionId: execution,
        reviewId,
        fromFile: registrationPath,
      },
      reviewerActor(runtimeSessionId),
    );
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    assert.ok(
      f.events().some((event) => event.type === "review_recorded" && event.payload.review.reviewId === reviewId),
      "the packet written in the review checkout registers the dispatched review",
    );
  } finally {
    await f.close();
  }
};

export const case_02: CaseFn = async (t) => {
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    closeoutProfile: "standard",
    providerInputLimit: 1_048_576,
    uniqueCut: true,
  });
  try {
    await f.install();
    const artifacts = Array.from({ length: 80 }, (_, i) => ({
      path: `${f.packagePath}/artifacts/evidence-${i}.log`,
      body: `FROZEN-${i}-HEAD\n${"accepted evidence line\n".repeat(1600)}FROZEN-${i}-TAIL\n`,
    }));
    assert.ok(artifacts.reduce((size, artifact) => size + artifact.body.length, 0) > 1_048_576);
    for (const artifact of artifacts) writeFileSync(path.join(f.root, "harness", artifact.path), artifact.body);
    assert.equal((await f.run({ kind: "doc-submit", taskId })).outcome, "applied");
    await f.submit();
    // The submit dispatched the reviewer itself; the retry lane is idempotent on the same cut key.
    const dispatched = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] }),
      step = dispatchesOf(dispatched)[0]!;
    assert.equal(dispatched.outcome, "applied", JSON.stringify(dispatched));
    assert.equal(step.outcome, "already_dispatched", JSON.stringify(step));
    assert.equal(f.launches.length, 1, "the provider accepted the first input");
    assert.equal(
      f.events().filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer")
        .length,
      f.launches.length,
      "the receipt's one dispatch step matches the one canonical reviewer launch",
    );
    const { dispatchId, runtimeSessionId } = step as Required<DispatchStep>,
      binding = reviewerExecutionBinding(runtimeSessionId, dispatchId),
      shown = await f.cell().run({ kind: "task-show", taskId }, binding),
      submitted = JSON.parse(String(shown.evidence)).executions.find(
        (execution: { executionId: string }) => execution.executionId === executionId,
      ).submission;
    assert.equal(shown.outcome, "applied", JSON.stringify(shown));
    assert.match(f.launches[0]!.prompt, new RegExp(submissionDigest(submitted)));
    for (const artifact of artifacts) {
      const anchor = submitted.artifacts.find((entry: { path: string }) => entry.path === artifact.path);
      assert.ok(anchor, `task-show exposes ${artifact.path}`);
      writeFileSync(path.join(f.root, "harness", artifact.path), "changed after submission\n");
      const read = await f.cell().run({ kind: "doc-show", path: anchor.path, raw: true }, binding);
      assert.equal(read.outcome, "applied", JSON.stringify(read));
      assert.equal(read.revision, anchor.revision);
      assert.equal(read.evidence, artifact.body);
      assert.equal(sha256Text(String(read.evidence)), anchor.blobSha256);
    }
    t.diagnostic(
      `Provider accepted ${f.launches[0]!.prompt.length}-character first input; all 80 frozen evidence files match submission digests.`,
    );
  } finally {
    await f.close();
  }
};

export const case_03: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    closeoutProfile: "standard",
    runtimePid: 2_147_483_646,
    uniqueCut: true,
  });
  try {
    await f.install();
    await f.submit();
    const dispatch = f
      .events()
      .findLast((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
    assert.ok(dispatch?.type === "runtime_dispatch_requested", "submission dispatched no reviewer");
    const { dispatchId, runtimeSessionId } = dispatch.payload,
      streamPath = dispatchStreamPath(f.root, dispatchId),
      runtimeTempDirectory = path.join(f.root, "user", "runtime-instances", "review-first", "tmp", runtimeSessionId);
    assert.equal(existsSync(streamPath), true, "review dispatch stream was not written");
    const liveness = await f.awaitRuntimeLiveness(runtimeSessionId);
    assert.equal(liveness.payload.runtimeSessionId, runtimeSessionId, "reviewer liveness belongs to another session");
    assert.equal(liveness.payload.processGroupPid, 2_147_483_646, "canonical owner process-group evidence differs");

    mkdirSync(runtimeTempDirectory, { recursive: true });
    writeFileSync(path.join(runtimeTempDirectory, "provider-temp"), "orphaned provider scratch");
    rmSync(streamPath, { force: true });
    assert.equal(existsSync(runtimeTempDirectory), true, "fixture did not create the orphaned runtime temp directory");
    await f.reopen();
    if (process.platform === "win32") {
      // Windows cannot prove a PID stopped once its local containment stream is gone;
      // plain cancel fails closed and only an explicit owner ruling releases the reviewer seat.
      await expectCoded(f.cell().cancelRuntime({ runtimeSessionId }, principal), "runtime_recovery_missing_dispatch");
      const ruled = await f.cell().cancelRuntime(
        {
          runtimeSessionId,
          ruling: "Owner confirmed the reviewer process stopped after its local stream was lost.",
        },
        principal,
      );
      assert.equal(ruled.detail, "ruling_resolved", JSON.stringify(ruled));
      assert.equal(
        existsSync(runtimeTempDirectory),
        true,
        "an unproven owner ruling must not reclaim a temp directory without stop proof",
      );
      assert.ok(
        f
          .events()
          .some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === runtimeSessionId &&
              event.payload.outcome === "unknown" &&
              event.payload.reasonCode === "ruling_resolved",
          ),
        "lost reviewer runtime did not publish its owner ruling outcome",
      );
    } else {
      const cancelled = await f.cell().cancelRuntime({ runtimeSessionId }, principal);
      assert.equal(cancelled.detail, "cancelled", JSON.stringify(cancelled));
      assert.equal(existsSync(runtimeTempDirectory), false, "ghost runtime temp directory was not reclaimed");
      assert.ok(
        f
          .events()
          .some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === runtimeSessionId &&
              event.payload.outcome === "cancelled" &&
              event.payload.reasonCode === "runtime_process_missing",
          ),
        "lost reviewer runtime did not publish a terminal outcome",
      );
    }

    const retried = dispatchesOf(await f.run({ kind: "task-dispatch-review", taskIds: [taskId] }))[0]!;
    assert.equal(retried.outcome, "dispatched", JSON.stringify(retried));
    assert.notEqual(retried.runtimeSessionId, runtimeSessionId);
    assert.equal(f.launches.length, 2, "review terminalization must release the reviewer seat");
  } finally {
    await f.close();
  }
};

export const case_04: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    const { dispatchId, runtimeSessionId } = dispatchesOf(receipt)[0]! as Required<DispatchStep>;
    const head = f.events().at(-1)!,
      body = "# Independent review\n\nThe submitted execution and report were checked.\n",
      report = `${f.packagePath}/artifacts/reports/${dispatchId}.md`,
      ref = "doc-sync-claims/0123456789abcdef0123456789abcdef",
      claim = path.join(f.root, ".harness", ref),
      action = {
        kind: "task-review-execution",
        taskId,
        executionId,
        reviewId: `review-${dispatchId}`,
        verdict: "approved",
        reason: "Checked the submitted execution.",
        evidenceChecked: ["tests"],
        findings: [],
        resolutions: [],
        docChanges: [
          {
            path: report,
            baseBlobSha256: null,
            policyId: classifyTextualArtifactPath(report)!.policyId,
            candidate: { ref, sha256: sha256Text(body), size: Buffer.byteLength(body), mediaType: "text/markdown" },
          },
        ],
        mirrorBaseCut: {
          revision: head.workspaceRevision,
          headDigest: `sha256:${sha256Text(
            serializeEventHead({
              revision: head.workspaceRevision,
              opId: head.opId,
              eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(head))}`,
            }),
          )}`,
        },
      };
    mkdirSync(path.dirname(claim), { recursive: true });
    writeFileSync(claim, body);
    const before = f.events().length,
      wrong = await f.cell().run({ ...action, reviewId: "review-unbound" }, reviewerActor(runtimeSessionId));
    assert.equal(wrong.code, "actor_unauthorized", JSON.stringify(wrong));
    assert.equal(f.events().length, before);
    assert.equal(existsSync(path.join(f.root, "harness", report)), false);
    writeFileSync(claim, body);
    const accepted = await f.cell().run(action, reviewerActor(runtimeSessionId));
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    const event = f.events().find((event) => event.opId === accepted.opId);
    assert.ok(event?.type === "review_recorded");
    assert.equal(event.payload.carriedDocumentClaims?.[0]?.path, report);
    assert.equal(event.payload.carriedDocumentClaims?.[0]?.candidate.sha256, sha256Text(body));
  } finally {
    await f.close();
  }
};

export const case_05: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { autoSubmit: false, uniqueCut: true });
  const runDecision = (action: Parameters<typeof f.run>[0]) => f.cell().run(action, withPolicyGroup(owner, "admin"));
  try {
    await f.install();
    const proposed = await runDecision({
      kind: "decision-propose",
      body: realizedDecisionBody("Independent dispatch review"),
      jsonInput: JSON.stringify({
        title: "Independent dispatch review",
        question: "Should the proposal receive independent review?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Require independent review" }],
        rejected: [{ id: "RJ1", text: "Self-review", whyNot: "Independent review is required" }],
        claims: [{ id: "C1", text: "The reviewer is independent.", loadBearing: true }],
        fulfillments: [],
      }),
    });
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string,
      shown = await runDecision({ kind: "decision-show", decisionId, includeBody: true }),
      digest = JSON.parse(String(shown.evidence)).decision.currentReviewContentDigest as string;
    const stale = await runDecision({
      kind: "decision-dispatch-review",
      decisionId,
      expectedDigest: `sha256:${"0".repeat(64)}`,
      runtimeInstanceId: "review-first",
    });
    assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
    assert.equal(stale.code, "version_conflict", JSON.stringify(stale));
    assert.equal(f.cell().status().state, "attached");
    assert.equal(f.launches.length, 0, "stale content must not launch a review");
    const receipt = await runDecision({
      kind: "decision-dispatch-review",
      decisionId,
      expectedDigest: digest,
      runtimeInstanceId: "review-first",
    });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(overGuiWire(receipt).status, "accepted_durable", JSON.stringify(receipt));
    assert.equal(f.launches.length, 1);
    assert.match(f.launches[0]!.prompt, new RegExp(decisionId, "u"));
    assert.ok(f.launches[0]!.prompt.includes(digest));
    const requested = f.events().filter((event) => event.type === "runtime_dispatch_requested");
    assert.equal(requested.length, 1);
    assert.deepEqual(requested[0]!.payload.reviewTarget, { kind: "decision", decisionId, digest });
    const mission = f.launches[0]!.prompt,
      missionDispatchId = requested[0]!.payload.dispatchId;
    assert.ok(
      mission.includes(`reviewId review-${missionDispatchId}`),
      "the dispatched mission must hand the reviewer the exact registration reviewId",
    );
    assert.ok(
      mission.includes(`reportRef harness/decisions/decision-${decisionId}/artifacts/reports/${missionDispatchId}.md`),
      "the dispatched mission must hand the reviewer the exact reportRef",
    );
    const retry = await runDecision({ kind: "decision-dispatch-review", decisionId });
    assert.equal(retry.outcome, "applied", JSON.stringify(retry));
    assert.equal(overGuiWire(retry).status, "accepted_durable", JSON.stringify(retry));
    assert.equal(f.launches.length, 1);
    const first = requested[0]!.payload;
    f.endPending();
    await f.awaitOutcome(first.runtimeSessionId);
    const redispatched = await runDecision({ kind: "decision-dispatch-review", decisionId });
    assert.equal(redispatched.outcome, "applied", JSON.stringify(redispatched));
    assert.equal(f.launches.length, 2, "an ended session without a review needs a new attempt");
    const second = f
      .events()
      .filter((event) => event.type === "runtime_dispatch_requested")
      .at(-1)!.payload;
    assert.notEqual(second.runtimeSessionId, first.runtimeSessionId);
    const reportRef = `decisions/decision-${decisionId}/artifacts/reports/${second.dispatchId}.md`;
    const reportPath = path.join(f.root, "harness", reportRef);
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, "# Review\n\nThe current Decision cut was reviewed.\n");
    const review = {
      kind: "decision-review",
      decisionId,
      reviewId: `review-${second.dispatchId}`,
      reviewContentDigest: digest,
      verdict: "approved",
      reason: "Independent dispatch review supports acceptance.",
      findings: [],
      evidenceChecked: [],
      reportRef,
    };
    await expectCoded(runDecision(review), "actor_unauthorized");
    await expectCoded(
      runDecision({
        ...review,
        decisionId: "decision-unrelated",
        executor: { kind: "agent", id: `runtime-session:${second.runtimeSessionId}` },
      }),
      "executor_binding_invalid",
    );
    await expectCoded(
      runDecision({
        ...review,
        reviewContentDigest: `sha256:${"0".repeat(64)}`,
        executor: { kind: "agent", id: `runtime-session:${second.runtimeSessionId}` },
      }),
      "invalid_transition",
    );
    const { kind, decisionId: reviewedDecisionId, ...packet } = review;
    const packetRef = `decisions/decision-${decisionId}/artifacts/reviews/${second.dispatchId}.json`;
    mkdirSync(path.dirname(path.join(f.root, "harness", packetRef)), { recursive: true });
    writeFileSync(path.join(f.root, "harness", packetRef), JSON.stringify(packet));
    const reviewed = await runDecision({
      kind,
      decisionId: reviewedDecisionId,
      fromFile: `harness/${packetRef}`,
      executor: { kind: "agent", id: `runtime-session:${second.runtimeSessionId}` },
    });
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    f.failPending();
    await f.awaitOutcome(second.runtimeSessionId);
    const registeredRetry = await runDecision({ kind: "decision-dispatch-review", decisionId });
    assert.equal(registeredRetry.outcome, "applied", JSON.stringify(registeredRetry));
    assert.equal(f.launches.length, 2, "a registered review must keep its ended dispatch idempotent");
    const accepted = await f.cell().run(
      {
        kind: "decision-accept",
        decisionId,
        reviewId: review.reviewId,
        expectedDigest: digest,
        rationale: "Independent review approved this cut.",
        judgmentOnlyRationale: "The reviewed decision needs no task.",
      },
      withPolicyGroup(
        { actor: { principal: owner.actor.principal, executor: null }, source: "local" as const },
        "admin",
      ),
    );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
  } finally {
    await f.close();
  }
};

export const case_06: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { autoSubmit: false, uniqueCut: true });
  const runDecision = (action: Parameters<typeof f.run>[0]) => f.cell().run(action, withPolicyGroup(owner, "admin"));
  try {
    await f.install();
    const second = await f.run({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "second-reviewer",
        name: "Second reviewer",
        instructions: "Inspect the decision cut and record your independent verdict.",
        runtimes: [{ type: "codex", model: "review-model" }],
        role: "reviewer",
      },
    });
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    const proposed = await runDecision({
      kind: "decision-propose",
      body: realizedDecisionBody("Explicit agent dispatch review"),
      jsonInput: JSON.stringify({
        title: "Explicit agent dispatch review",
        question: "Should the explicit --agent refusal apply here too?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Refuse on a held slot" }],
        rejected: [{ id: "RJ1", text: "Return the other dispatch", whyNot: "It misattributes the reviewer" }],
        claims: [{ id: "C1", text: "One cut holds one review dispatch.", loadBearing: true }],
        fulfillments: [],
      }),
    });
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string;
    assert.equal((await runDecision({ kind: "decision-dispatch-review", decisionId })).outcome, "applied");
    assert.equal(f.launches.length, 1);
    const refused = await runDecision({
      kind: "decision-dispatch-review",
      decisionId,
      agentId: "second-reviewer",
    }).catch((error: { code?: string; message?: string }) => error);
    await expectCoded(Promise.resolve(refused), "review_dispatch_failed");
    assert.match(
      (refused as { rejectionExplanation?: string }).rejectionExplanation ??
        (refused as { message?: string }).message ??
        JSON.stringify(refused),
      /--agent second-reviewer was not dispatched/u,
    );
    assert.equal(f.launches.length, 1, "the refusal must not launch the requested reviewer");
    const plain = await runDecision({ kind: "decision-dispatch-review", decisionId });
    assert.equal(plain.outcome, "applied", JSON.stringify(plain));
    const step = (Array.isArray(plain.dispatches) ? plain.dispatches : [])[0] as Record<string, unknown>;
    assert.equal(step.outcome, "already_dispatched");
    assert.equal(step.agentId, "closeout-reviewer");
    assert.equal(step.instanceId, "review-first");
  } finally {
    await f.close();
  }
};

export const case_07: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { autoSubmit: false, uniqueCut: true });
  const runDecision = (action: Parameters<typeof f.run>[0]) => f.cell().run(action, withPolicyGroup(owner, "admin"));
  try {
    await f.install();
    const proposed = await runDecision({
      kind: "decision-propose",
      body: realizedDecisionBody("Published dispatch review"),
      jsonInput: JSON.stringify({
        title: "Published dispatch review",
        question: "Should the dispatched review's artifacts be published?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Publish the review artifacts" }],
        rejected: [{ id: "RJ1", text: "Leave them untracked", whyNot: "The ledger must hold the review" }],
        claims: [{ id: "C1", text: "The reviewer is independent.", loadBearing: true }],
        fulfillments: [],
      }),
    });
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string,
      shown = await runDecision({ kind: "decision-show", decisionId, includeBody: true }),
      digest = JSON.parse(String(shown.evidence)).decision.currentReviewContentDigest as string,
      receipt = await runDecision({ kind: "decision-dispatch-review", decisionId }),
      step = dispatchesOf(receipt)[0]!,
      dispatchId = step.dispatchId!,
      runtimeSessionId = step.runtimeSessionId!,
      packageRoot = `decisions/decision-${decisionId}`,
      reportRef = `${packageRoot}/artifacts/reports/${dispatchId}.md`,
      packetRef = `${packageRoot}/artifacts/reports/${dispatchId}.json`;
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.match(
      f.launches[0]!.prompt,
      new RegExp(`artifacts/reports/${dispatchId}\\.json`, "u"),
      "the dispatch must assign the reviewer one packet path",
    );
    const authored = path.join(f.root, "harness", packetRef);
    mkdirSync(path.dirname(authored), { recursive: true });
    writeFileSync(path.join(f.root, "harness", reportRef), "# Review\n\nThe Decision cut was reviewed.\n");
    writeFileSync(
      authored,
      JSON.stringify({
        reviewId: `review-${dispatchId}`,
        reviewContentDigest: digest,
        verdict: "approved",
        reason: "The frozen Decision document supports acceptance.",
        findings: [],
        evidenceChecked: ["decision.md"],
        reportRef,
      }),
    );
    const reviewed = await runDecision({
      kind: "decision-review",
      decisionId,
      fromFile: `harness/${packetRef}`,
      executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
    });
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    const reviewEvent = f.events().find((event) => event.opId === reviewed.opId),
      carried = reviewEvent?.type === "decision_review_recorded" ? reviewEvent.payload.carriedDocumentClaims : null;
    assert.deepEqual(
      (carried ?? []).map((change) => change.path).sort(),
      [packetRef, reportRef].sort(),
      "recording the review must publish the report and its packet together",
    );
    const outcome = await f.settleDecisionReview(runtimeSessionId, "Reviewed and recorded.");
    assert.equal(outcome, "succeeded", "a registered decision review settles as succeeded");
    const archive = f
      .events()
      .find(
        (event) =>
          event.type === "documents_written" &&
          (event.payload.changes as { readonly path: string }[]).some(
            (change) => change.path === `${packageRoot}/artifacts/dispatches/${dispatchId}.json`,
          ),
      );
    assert.ok(archive, "the settlement archive must publish the decision dispatch record");
    const archivePaths = (archive.payload.changes as { readonly path: string }[]).map((change) => change.path);
    assert.ok(
      archivePaths.includes(`${packageRoot}/artifacts/missions/${dispatchId}.md`),
      `archive changes: ${JSON.stringify(archivePaths)}`,
    );
    for (const opId of [reviewed.opId, archive.opId])
      await f
        .cell()
        .run(
          { kind: "receipt-show", opId, waitFor: ["git_verified", "worktree_visible"], timeoutMs: 5000 },
          withPolicyGroup(owner, "admin"),
        );
    for (const logical of [
      reportRef,
      packetRef,
      `${packageRoot}/artifacts/dispatches/${dispatchId}.json`,
      `${packageRoot}/artifacts/missions/${dispatchId}.md`,
    ])
      execFileSync("git", ["-C", f.root, "ls-files", "--error-unmatch", "--", `harness/${logical}`], {
        stdio: "ignore",
      });
  } finally {
    await f.close();
  }
};
