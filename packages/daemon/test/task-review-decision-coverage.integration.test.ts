// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ReviewV1 } from "@harness-anything/kernel";
import { acceptedWorkDecision, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";

const timeout = process.platform === "win32" ? 120_000 : 60_000;

for (const scenario of ["unlinked approval", "linked approval", "linked changes requested"] as const) {
  test(`review-execution Decision coverage: ${scenario}`, { timeout }, async () => {
    const f = await fixture(false, true, false, false, false, { autoSubmit: false, closeoutProfile: "standard" });
    try {
      let clause: string | undefined;
      if (scenario !== "unlinked approval") {
        const decisionId = await acceptedWorkDecision(f.cell(), owner, taskId);
        clause = `decision/${decisionId}/CH1`;
        const linked = await f.run({
          kind: "relation-relate",
          sourceRef: clause,
          targetRef: `task/${taskId}`,
          relationType: "derives",
          rationale: "The fixture task implements the chosen clause.",
          expectedVersion: 0,
        });
        assert.equal(linked.outcome, "applied", JSON.stringify(linked));
        await waitForFixturePublication(f.cell(), linked.opId, owner);
      }
      await f.install();
      await f.submit();
      const dispatch = f
        .events()
        .findLast((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
      assert.ok(dispatch?.type === "runtime_dispatch_requested");
      const { dispatchId, runtimeSessionId } = dispatch.payload,
        binding = withPolicyGroup(
          {
            actor: {
              principal: owner.actor.principal,
              executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
            },
            source: "local" as const,
          },
          "admin",
        ),
        reviewId = `review-${dispatchId}`,
        reportDir = path.join(f.root, "harness", f.packagePath, "artifacts", "reports"),
        fromFile = path.join(reportDir, `${dispatchId}.json`),
        rejecting = scenario === "linked changes requested",
        packet = {
          verdict: rejecting ? "changes_requested" : "approved",
          reason: "Inspected the submitted cut.",
          evidenceChecked: ["closeout.md"],
          findings: rejecting ? [{ findingId: "F1", blocking: true, text: "Correct a blocking behavior defect." }] : [],
        },
        action = { kind: "task-review-execution", taskId, executionId, reviewId, fromFile },
        record = (checks?: ReviewV1["decisionChecks"]) => {
          writeFileSync(
            fromFile,
            JSON.stringify({ ...packet, ...(checks === undefined ? {} : { decisionChecks: checks }) }),
          );
          return f.cell().run(action, binding);
        };
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(path.join(reportDir, `${dispatchId}.md`), "# Review\n\nInspected the submission.\n");
      const decisionChecks =
        scenario === "linked approval" && clause !== undefined
          ? [{ ref: clause, status: "satisfied" as const }]
          : undefined;
      if (decisionChecks) {
        const refused = await record();
        assert.equal(refused.code, "decision_fulfillment_missing", JSON.stringify(refused));
        assert.match(JSON.stringify(refused), /decisionChecks/u);
        assert.ok(JSON.stringify(refused).includes(clause!), JSON.stringify(refused));
      }
      const accepted = await record(decisionChecks);
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      const shown = await f.run({ kind: "task-show", taskId }),
        review = (JSON.parse(String(shown.evidence)).reviews as readonly ReviewV1[]).find(
          (entry) => entry.reviewId === reviewId,
        );
      assert.equal(review?.verdict, packet.verdict);
      assert.deepEqual(review?.decisionChecks, decisionChecks);
    } finally {
      await f.close();
    }
  });
}
