// Consolidated test case bodies for decision-provider.integration.test.ts (Wave 11).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  type DecisionDocumentState,
  decisionReviewContentDigest,
  deriveRelationId,
  serializeCanonicalEvent,
} from "@harness-anything/kernel";
import { makeTaskEventReader, openPersistentWriterEpoch } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedDecisionBody } from "../../../tools/fixtures/task-plan.mjs";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { resolveRepoBootstrap } from "../src/daemon-host/repo-bootstrap.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openFencedRepoCell } from "./repo-settings.fixture.ts";

type Wave11CaseFn = (t: TestContext) => void | Promise<void>;

export function createDecisionReviewIndependenceCases() {
  let case0!: Wave11CaseFn;
  let case1!: Wave11CaseFn;
  let case2!: Wave11CaseFn;
  let case3!: Wave11CaseFn;
  let case4!: Wave11CaseFn;
  let case5!: Wave11CaseFn;
  let case6!: Wave11CaseFn;
  let case7!: Wave11CaseFn;
  let case8!: Wave11CaseFn;
  let case9!: Wave11CaseFn;
  let case10!: Wave11CaseFn;
  const proposer = withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-proposer" },
        executor: { kind: "agent" as const, id: "proposer-agent" },
      },
      source: "local" as const,
      authorizationBindingMode: "declared" as const,
    },
    "contributor",
  );

  case0 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-independence-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("decision-review-independence"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "decision-review-independence-test",
    });
    try {
      const settingsOwner = withPolicyGroup(
        { actor: { principal: proposer.actor.principal, executor: null }, source: "local" as const },
        "contributor",
      );
      const settingsUpdated = await cell.run(
        {
          kind: "settings-update",
          decisionReviewRequirement: "high",
          reviewIndependence: "principal",
          idempotencyKey: "decision-review-policy",
        },
        settingsOwner,
      );
      assert.equal(settingsUpdated.outcome, "applied", JSON.stringify(settingsUpdated));
      const proposed = await cell.run(decisionProposal(), proposer),
        decisionId = receiptJson(proposed).decisionId as string,
        proposedDigest = (
          receiptJson(await cell.run({ kind: "decision-show", decisionId, includeBody: true }, proposer)).decision as {
            readonly currentReviewContentDigest: string;
          }
        ).currentReviewContentDigest,
        owner = withPolicyGroup({ ...proposer, actor: { ...proposer.actor, executor: null } }, "admin"),
        independentReviewer = withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-reviewer" },
              executor: null,
            },
            source: "local" as const,
          },
          "admin",
        );
      assert.deepEqual(proposed.nextActions, [
        `ha decision dispatch-review ${decisionId} --expected-digest ${proposedDigest}`,
      ]);
      const relatedDecisionIds: string[] = [];
      for (const suffix of ["relation-a", "relation-b"]) {
        const relatedProposal = await cell.run(
          { ...decisionProposal(), body: realizedDecisionBody(`Review independence ${suffix}`) },
          proposer,
        );
        relatedDecisionIds.push(receiptJson(relatedProposal).decisionId as string);
      }
      for (const [targetDecisionId, rationale] of [
        [relatedDecisionIds[0], "The first relation belongs to the proposed Decision."],
        [relatedDecisionIds[1], "The second relation was added after proposal publication."],
      ] as const) {
        const related = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${decisionId}`,
            targetRef: `decision/${targetDecisionId}`,
            relationType: "relates",
            rationale,
            expectedVersion: 0,
          },
          proposer,
        );
        assert.equal(related.outcome, "applied", JSON.stringify(related));
      }
      const shown = receiptJson(await cell.run({ kind: "decision-show", decisionId, includeBody: true }, owner))
          .decision as DecisionDocumentState & {
          readonly body: { readonly body: string };
          readonly currentReviewContentDigest: `sha256:${string}`;
        },
        digest = shown.currentReviewContentDigest,
        unreviewed = await cell.run(
          {
            kind: "decision-accept",
            decisionId,
            rationale: "The high-risk Decision needs an independent review.",
            judgmentOnlyRationale: "No review was selected.",
            expectedDigest: digest,
          },
          owner,
        );
      assert.deepEqual(
        { outcome: unreviewed.outcome, code: unreviewed.code },
        { outcome: "op_rejected", code: "invalid_transition" },
      );
      assert.deepEqual(unreviewed.nextActions, [
        `ha decision dispatch-review ${decisionId} --expected-digest ${digest}`,
      ]);
      const humanApprovedProposal = await cell.run(
          { ...decisionProposal(), body: realizedDecisionBody("Human-approved review requirement") },
          proposer,
        ),
        humanApprovedDecisionId = receiptJson(humanApprovedProposal).decisionId as string,
        humanApprovedDigest = (
          receiptJson(await cell.run({ kind: "decision-show", decisionId: humanApprovedDecisionId }, owner))
            .decision as {
            readonly currentReviewContentDigest: `sha256:${string}`;
          }
        ).currentReviewContentDigest,
        consentAccept = {
          kind: "decision-accept" as const,
          decisionId: humanApprovedDecisionId,
          rationale: "The owner approved the current high-risk Decision content.",
          judgmentOnlyRationale: "Human consent records approval, not an independent review.",
          consentBy: proposer.actor.principal.personId,
          consentAt: "2026-09-29T01:02:03.000Z",
          consentChannel: "chat" as const,
        },
        consentWithoutReview = await cell.run(consentAccept, owner);
      assert.deepEqual(
        { outcome: consentWithoutReview.outcome, code: consentWithoutReview.code },
        { outcome: "op_rejected", code: "invalid_transition" },
        "human consent no longer exempts a high-risk Decision from the review requirement",
      );
      assert.match(String(consentWithoutReview.rejectionExplanation), /requires an approved review/u);
      assert.deepEqual(
        consentWithoutReview.nextActions,
        [`ha decision dispatch-review ${humanApprovedDecisionId} --expected-digest ${humanApprovedDigest}`],
        "the consent-only rejection must point at the review dispatch command",
      );
      const humanApprovedReportRef = `decisions/decision-${humanApprovedDecisionId}/artifacts/reports/human-approved.md`;
      writeReport(rootDir, humanApprovedReportRef);
      const humanApprovedReview = await cell.run(
        {
          kind: "decision-review",
          decisionId: humanApprovedDecisionId,
          reviewId: "review-human-approved",
          reviewContentDigest: humanApprovedDigest,
          verdict: "approved",
          reason: "The current content was independently reviewed before the owner accepted it.",
          findings: [],
          evidenceChecked: [],
          reportRef: humanApprovedReportRef,
        },
        independentReviewer,
      );
      assert.equal(humanApprovedReview.outcome, "applied", JSON.stringify(humanApprovedReview));
      const humanApproved = await cell.run(consentAccept, owner);
      assert.equal(humanApproved.outcome, "applied", JSON.stringify(humanApproved));
      const humanApprovedConsent = (
        receiptJson(await cell.run({ kind: "decision-show", decisionId: humanApprovedDecisionId }, owner)).decision as {
          readonly judgmentConsents: readonly { readonly basis?: string }[];
        }
      ).judgmentConsents.at(-1);
      assert.equal(humanApprovedConsent?.basis, "human");
      const staleReviewProposal = await cell.run(
          { ...decisionProposal(), body: realizedDecisionBody("Stale approved review cut") },
          proposer,
        ),
        staleReviewDecisionId = receiptJson(staleReviewProposal).decisionId as string,
        staleReviewDigest = (
          receiptJson(await cell.run({ kind: "decision-show", decisionId: staleReviewDecisionId }, proposer))
            .decision as {
            readonly currentReviewContentDigest: `sha256:${string}`;
          }
        ).currentReviewContentDigest,
        staleReviewReportRef = `decisions/decision-${staleReviewDecisionId}/artifacts/reports/stale-cut.md`;
      writeReport(rootDir, staleReviewReportRef);
      const staleCutReview = await cell.run(
        {
          kind: "decision-review",
          decisionId: staleReviewDecisionId,
          reviewId: "review-stale-cut",
          reviewContentDigest: staleReviewDigest,
          verdict: "approved",
          reason: "This approval is pinned to the original Decision content.",
          findings: [],
          evidenceChecked: [],
          reportRef: staleReviewReportRef,
        },
        independentReviewer,
      );
      assert.equal(staleCutReview.outcome, "applied", JSON.stringify(staleCutReview));
      const staleCutAmendment = await cell.run(
        {
          kind: "decision-amend",
          decisionId: staleReviewDecisionId,
          reason: "Correct content after the approved review.",
          title: "Corrected after approval",
          standingPolicy: false,
          fulfillments: [],
          sets: [],
          appends: [],
        },
        proposer,
      );
      assert.equal(staleCutAmendment.outcome, "applied", JSON.stringify(staleCutAmendment));
      const currentReviewDigest = (
        receiptJson(await cell.run({ kind: "decision-show", decisionId: staleReviewDecisionId }, proposer))
          .decision as {
          readonly currentReviewContentDigest: `sha256:${string}`;
        }
      ).currentReviewContentDigest;
      assert.notEqual(currentReviewDigest, staleReviewDigest);
      const staleCutAccept = await cell.run(
        {
          kind: "decision-accept",
          decisionId: staleReviewDecisionId,
          rationale: "Attempt acceptance using the original approval.",
          judgmentOnlyRationale: null,
          expectedDigest: staleReviewDigest,
          consentBy: proposer.actor.principal.personId,
          consentAt: "2026-09-29T01:02:03.000Z",
          consentChannel: "chat",
        },
        owner,
      );
      assert.deepEqual(
        { outcome: staleCutAccept.outcome, code: staleCutAccept.code },
        { outcome: "op_rejected", code: "invalid_transition" },
      );
      assert.match(String(staleCutAccept.rejectionExplanation), /review content changed/u);
      const reportRef = `decisions/decision-${decisionId}/artifacts/reports/independent.md`;
      const samePrincipalReportRef = `decisions/decision-${decisionId}/artifacts/reports/same-principal.md`;
      writeReport(rootDir, samePrincipalReportRef);
      const samePrincipalReviewer = withPolicyGroup(
        {
          actor: {
            principal: proposer.actor.principal,
            executor: null,
          },
          source: "local" as const,
        },
        "admin",
      );
      const samePrincipalReview = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-same-principal",
          reviewContentDigest: digest,
          verdict: "approved",
          reason: "A direct human still represents the proposal owner principal.",
          findings: [],
          evidenceChecked: [],
          reportRef: samePrincipalReportRef,
        },
        samePrincipalReviewer,
      );
      assert.deepEqual(
        { outcome: samePrincipalReview.outcome, code: samePrincipalReview.code },
        { outcome: "op_rejected", code: "actor_unauthorized" },
      );
      const missingReport = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-independent",
          reviewContentDigest: digest,
          verdict: "approved",
          reason: "The current content and evidence support acceptance.",
          findings: [],
          evidenceChecked: [],
          reportRef,
        },
        independentReviewer,
      );
      assert.deepEqual(
        { outcome: missingReport.outcome, code: missingReport.code },
        { outcome: "op_rejected", code: "review_report_missing" },
      );
      assert.match(
        String(missingReport.rejectionExplanation),
        new RegExp(reportRef.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
      );
      writeReport(rootDir, reportRef);
      const reviewed = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-independent",
          reviewContentDigest: digest,
          verdict: "approved",
          reason: "The current content and evidence support acceptance.",
          findings: [],
          evidenceChecked: [],
          reportRef,
        },
        independentReviewer,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const reviewEvent = makeTaskEventReader({ repoId: "decision-review-independence", rootDir }).readEvent(
        reviewed.opId,
      );
      assert.ok(reviewEvent?.schema === "decision-event/v1" && reviewEvent.type === "decision_review_recorded");
      assert.equal(reviewEvent.payload.carriedDocumentClaims?.[0]?.path, reportRef);
      const report = await cell.run({ kind: "doc-show", path: reportRef }, independentReviewer);
      assert.equal(report.outcome, "applied", JSON.stringify(report));
      assert.match(String(report.evidence), /The current Decision cut was reviewed/u);
      const reviewedShow = receiptJson(await cell.run({ kind: "decision-show", decisionId }, owner)).decision as {
          readonly currentReviewContentDigest: unknown;
          readonly acceptReviewReadiness: unknown;
        },
        listed = (await cell.read("repo.decisions.list", { projection: "full" }, owner)).decisions.find(
          (row: { readonly decisionId: string }) => row.decisionId === decisionId,
        );
      assert.equal(reviewedShow.currentReviewContentDigest, digest);
      assert.notEqual(reviewedShow.acceptReviewReadiness, null);
      assert.deepEqual(
        { digest: listed?.currentReviewContentDigest, readiness: listed?.acceptReviewReadiness, body: listed?.body },
        { digest, readiness: reviewedShow.acceptReviewReadiness, body: null },
        "full list rows carry the same review cut and readiness as decision-show without returning the body",
      );
      const accepted = await cell.run(
        {
          kind: "decision-accept",
          decisionId,
          rationale: "An independent agent reviewed the proposal.",
          judgmentOnlyRationale: "Executor-axis independence is satisfied.",
          reviewId: "review-independent",
          expectedDigest: digest,
        },
        owner,
      );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      const acceptedDecision = receiptJson(
        await cell.run({ kind: "decision-show", decisionId, includeBody: true }, owner),
      ).decision as { readonly acceptReviewReadiness: unknown };
      assert.equal(acceptedDecision.acceptReviewReadiness, null);
      const acceptedAgenda = await cell.read("repo.agenda.read", { limit: 50 }, owner);
      assert.deepEqual(acceptedAgenda.awaitingYou, []);
      assert.deepEqual(acceptedAgenda.answeredForYou, []);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case1 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-authority-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("decision-review-authority"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "decision-review-authority-test",
    });
    const other = withPolicyGroup(
        withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-other" },
              executor: { kind: "agent" as const, id: "other-agent" },
            },
            source: "local" as const,
            authorizationBindingMode: "declared" as const,
          },
          "contributor",
        ),
        "maintainer",
      ),
      repoWriter = withPolicyGroup(
        {
          actor: {
            principal: { personId: "person-repo-writer" },
            executor: { kind: "agent" as const, id: "repo-writer-agent" },
          },
          source: "local" as const,
          authorizationBindingMode: "declared" as const,
        },
        "contributor",
      ),
      humanOwner = withPolicyGroup(
        {
          actor: { principal: other.actor.principal, executor: null },
          source: "local" as const,
          authorizationBindingMode: "declared" as const,
        },
        "maintainer",
      ),
      approval = {
        consentBy: other.actor.principal.personId,
        consentAt: "2026-09-28T01:02:03.000Z",
        consentChannel: "chat" as const,
      };
    try {
      const proposed = await cell.run(decisionProposal(), proposer),
        decisionId = receiptJson(proposed).decisionId as string,
        shown = receiptJson(await cell.run({ kind: "decision-show", decisionId, includeBody: true }, proposer))
          .decision as DecisionDocumentState & { readonly body: { readonly body: string } },
        { body, ...current } = shown,
        digest = decisionReviewContentDigest({ ...current, relations: [] }, body.body);
      const foreignAccept = await cell.run(
        {
          kind: "decision-accept",
          decisionId,
          rationale: "A different principal cannot accept without approval.",
          judgmentOnlyRationale: "No owner authority was supplied.",
        },
        other,
      );
      assert.deepEqual(
        { outcome: foreignAccept.outcome, code: foreignAccept.code },
        { outcome: "op_rejected", code: "actor_unauthorized" },
      );
      const foreignDefer = await cell.run(
        { kind: "decision-defer", decisionId, reason: "A different principal cannot defer without approval." },
        other,
      );
      assert.deepEqual(
        { outcome: foreignDefer.outcome, code: foreignDefer.code },
        { outcome: "op_rejected", code: "actor_unauthorized" },
      );
      const unqualifiedApproval = await cell.run(
        {
          kind: "decision-accept",
          decisionId,
          rationale: "Consent cannot grant a principal missing action authority.",
          judgmentOnlyRationale: "The principal has no action authority.",
          consentBy: repoWriter.actor.principal.personId,
          consentAt: approval.consentAt,
          consentChannel: approval.consentChannel,
        },
        { ...repoWriter, identityAuthorization: undefined },
      );
      assert.deepEqual(
        { outcome: unqualifiedApproval.outcome, code: unqualifiedApproval.code },
        { outcome: "op_rejected", code: "authorization_denied" },
      );
      const reviewer = withPolicyGroup(
        {
          actor: { principal: { personId: "person-reviewer" }, executor: null },
          source: "local" as const,
        },
        "admin",
      );
      const reportRef = `decisions/decision-${decisionId}/artifacts/reports/changes-requested.md`;
      writeReport(rootDir, reportRef);
      const reviewed = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-changes-requested",
          reviewContentDigest: digest,
          verdict: "changes_requested",
          reason: "The proposal needs a named correction.",
          findings: [{ findingId: "finding-1", text: "Name the correction before acceptance." }],
          evidenceChecked: [],
          reportRef,
        },
        reviewer,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const secondReportRef = `decisions/decision-${decisionId}/artifacts/reports/changes-requested-2.md`;
      writeReport(rootDir, secondReportRef);
      const reviewedAgain = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-changes-requested-2",
          reviewContentDigest: digest,
          verdict: "changes_requested",
          reason: "The proposal needs a second named correction.",
          findings: [{ findingId: "finding-2", text: "Name the second correction before acceptance." }],
          evidenceChecked: [],
          reportRef: secondReportRef,
        },
        reviewer,
      );
      assert.equal(reviewedAgain.outcome, "applied", JSON.stringify(reviewedAgain));
      const awaitsRelationId = deriveRelationId({
          source: `decision/${decisionId}`,
          target: `person/${proposer.actor.principal.personId}`,
          type: "awaits",
          direction: "directed",
        }),
        [firstAsk] = relationRows(
          await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer),
        );
      assert.equal(firstAsk?.state, "active");
      assert.match(firstAsk?.rationale ?? "", /^consent: /u);
      assert.equal(
        decisionReviewContentDigest(
          {
            ...current,
            relations: [
              {
                relation_id: firstAsk!.relationId,
                source: firstAsk!.sourceRef,
                target: firstAsk!.targetRef,
                type: firstAsk!.relationType as "awaits",
                strength: firstAsk!.strength as "strong",
                direction: firstAsk!.direction as "directed",
                origin: firstAsk!.origin as "authored",
                state: firstAsk!.state as "active",
                rationale: firstAsk!.rationale,
              },
            ],
          },
          body.body,
        ),
        digest,
      );
      const blockedAgenda = await cell.read("repo.agenda.read", { limit: 50 }, proposer);
      assert.deepEqual(
        blockedAgenda.awaitingYou.map(({ sourceRef }: { readonly sourceRef: string }) => sourceRef),
        [`decision/${decisionId}`],
      );
      assert.equal(
        [...blockedAgenda.decisionReviewInProgress, ...blockedAgenda.awaitingDecision].some(
          (row: { readonly decisionId: string }) => row.decisionId === decisionId,
        ),
        false,
        "an unresolved changes_requested Decision is surfaced only through its awaits row",
      );
      const override = {
        kind: "decision-override-review" as const,
        decisionId,
        reviewContentDigest: digest,
        reviewIds: ["review-changes-requested"],
        reason: "The authenticated principal explicitly accepts the named disagreement.",
      };
      const agentOverride = await cell.run(override, other);
      assert.deepEqual(
        { outcome: agentOverride.outcome, code: agentOverride.code },
        { outcome: "op_rejected", code: "actor_unauthorized" },
      );
      const humanOverride = await cell.run(override, humanOwner);
      assert.equal(humanOverride.outcome, "applied", JSON.stringify(humanOverride));
      assert.equal(
        relationRows(await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer)).find(
          ({ relationId }) => relationId === awaitsRelationId,
        )?.state,
        "active",
      );
      const partiallyDisposedAgenda = await cell.read("repo.agenda.read", { limit: 50 }, proposer);
      assert.deepEqual(
        partiallyDisposedAgenda.awaitingYou.map(({ sourceRef }: { readonly sourceRef: string }) => sourceRef),
        [`decision/${decisionId}`],
      );
      const secondOverride = await cell.run({ ...override, reviewIds: ["review-changes-requested-2"] }, humanOwner);
      assert.equal(secondOverride.outcome, "applied", JSON.stringify(secondOverride));
      const disposedAgenda = await cell.read("repo.agenda.read", { limit: 50 }, proposer);
      assert.deepEqual(
        disposedAgenda.awaitingYou.map(({ sourceRef }: { readonly sourceRef: string }) => sourceRef),
        [`decision/${decisionId}`],
        "overrides dispose current blockers but do not replace the proposal owner's finding responses",
      );
      assert.deepEqual(disposedAgenda.answeredForYou, []);
      const approvedOverride = await cell.run(
        { ...override, reviewIds: ["review-changes-requested"], ...approval },
        other,
      );
      assert.equal(approvedOverride.outcome, "applied", JSON.stringify(approvedOverride));

      writeReport(rootDir, `decisions/decision-${decisionId}/artifacts/reports/changes-requested-again.md`);
      const secondReview = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-changes-requested-again",
          reviewContentDigest: digest,
          verdict: "changes_requested",
          reason: "A later review identified another correction.",
          findings: [{ findingId: "finding-2", text: "Address the later correction." }],
          evidenceChecked: [],
          reportRef: `decisions/decision-${decisionId}/artifacts/reports/changes-requested-again.md`,
        },
        reviewer,
      );
      assert.equal(secondReview.outcome, "applied", JSON.stringify(secondReview));
      assert.equal(
        relationRows(await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer)).find(
          ({ relationId }) => relationId === awaitsRelationId,
        )?.state,
        "active",
      );
      assert.deepEqual(
        (await cell.read("repo.agenda.read", { limit: 50 }, proposer)).awaitingYou.map(
          ({ sourceRef }: { readonly sourceRef: string }) => sourceRef,
        ),
        [`decision/${decisionId}`],
      );
      const amended = await cell.run(
        {
          kind: "decision-amend",
          decisionId,
          reason: "Update content after the requested review changes.",
          standingPolicy: false,
          fulfillments: [],
          sets: [],
          appends: [],
          body: realizedDecisionBody("Review independence amended"),
        },
        proposer,
      );
      assert.equal(amended.outcome, "applied", JSON.stringify(amended));
      assert.equal(
        relationRows(await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer)).find(
          ({ relationId }) => relationId === awaitsRelationId,
        )?.state,
        "active",
      );
      const amendedDecision = receiptJson(
        await cell.run({ kind: "decision-show", decisionId, includeBody: true }, proposer),
      ).decision as { readonly currentReviewContentDigest: `sha256:${string}` };
      const unansweredAgenda = await cell.read("repo.agenda.read", { limit: 50 }, proposer);
      assert.deepEqual(
        unansweredAgenda.awaitingYou.map(({ sourceRef }: { readonly sourceRef: string }) => sourceRef),
        [`decision/${decisionId}`],
        "historical unanswered findings remain visible through the awaits row after a new content cut",
      );
      const requirementUpdated = await cell.run(
        {
          kind: "settings-update",
          decisionReviewRequirement: "high",
          idempotencyKey: "require-review-before-responses",
        },
        withPolicyGroup(
          { actor: { principal: proposer.actor.principal, executor: null }, source: "local" as const },
          "contributor",
        ),
      );
      assert.equal(requirementUpdated.outcome, "applied", JSON.stringify(requirementUpdated));
      const responded = await cell.run(
        {
          kind: "decision-respond-review",
          decisionId,
          responses: [
            {
              reviewId: "review-changes-requested",
              findingId: "finding-1",
              disposition: "adopt",
              rationale: "The amended content names the first correction.",
              amendmentRef: "decision-amend:Review independence amended",
            },
            {
              reviewId: "review-changes-requested-2",
              findingId: "finding-2",
              disposition: "rebut",
              rationale: "The second request conflicts with the chosen tradeoff.",
              amendmentRef: null,
            },
            {
              reviewId: "review-changes-requested-again",
              findingId: "finding-2",
              disposition: "adopt",
              rationale: "The amended content addresses the later correction.",
              amendmentRef: "decision-amend:Review independence amended",
            },
          ],
        },
        proposer,
      );
      assert.equal(responded.outcome, "applied", JSON.stringify(responded));
      assert.deepEqual(responded.nextActions, [
        `ha decision dispatch-review ${decisionId} --expected-digest ${amendedDecision.currentReviewContentDigest}`,
      ]);
      assert.equal(
        relationRows(await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer)).find(
          ({ relationId }) => relationId === awaitsRelationId,
        )?.state,
        "retired",
        "under a high requirement the answered cut now awaits review, which is not an owner-response blocker",
      );
      assert.deepEqual((await cell.read("repo.agenda.read", { limit: 50 }, proposer)).awaitingYou, []);
      const reviewRequiredAgenda = await cell.read("repo.agenda.read", { limit: 50 }, proposer);
      assert.deepEqual(
        reviewRequiredAgenda.awaitingDecisionReview.map(
          ({ decisionId: queuedId }: { readonly decisionId: string }) => queuedId,
        ),
        [decisionId],
        "a high-risk cut with all historical findings answered is queued for review",
      );
      assert.deepEqual(
        reviewRequiredAgenda.awaitingYou,
        [],
        "review_required is not an owner-response blocker and must not create an awaits edge",
      );
      writeReport(rootDir, `decisions/decision-${decisionId}/artifacts/reports/amended-cut.md`);
      const newCutReview = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-amended-cut",
          reviewContentDigest: amendedDecision.currentReviewContentDigest,
          verdict: "changes_requested",
          reason: "The amended cut has a new correction.",
          findings: [{ findingId: "finding-amended", text: "Address the amended-cut correction." }],
          evidenceChecked: [],
          reportRef: `decisions/decision-${decisionId}/artifacts/reports/amended-cut.md`,
        },
        reviewer,
      );
      assert.equal(newCutReview.outcome, "applied", JSON.stringify(newCutReview));
      const rejected = await cell.run(
        { kind: "decision-reject", decisionId, reason: "The owner rejects the amended proposal." },
        humanOwner,
      );
      assert.equal(rejected.outcome, "applied", JSON.stringify(rejected));
      const rejectedAgenda = await cell.read("repo.agenda.read", { limit: 50 }, proposer);
      assert.deepEqual(rejectedAgenda.awaitingYou, []);
      assert.deepEqual(rejectedAgenda.answeredForYou, []);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case2 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-human-consent-"));
    initRepo(rootDir);
    const options = {
      repoId: workspaceId("human-consent"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "human-consent-test",
    };
    let cell = await openRepoCell(options);
    const binding = withPolicyGroup(proposer, "maintainer"),
      consentAt = "2026-09-12T01:02:03.000Z";
    const eventIds: string[] = [];
    try {
      for (const [variant, adjudication] of [
        [
          "accept",
          (decisionId: string) =>
            ({
              kind: "decision-accept",
              decisionId,
              rationale: "The principal explicitly approved this outcome in chat.",
              judgmentOnlyRationale: "The principal explicitly approved this outcome in chat.",
            }) as const,
        ] as const,
        [
          "reject",
          (decisionId: string) =>
            ({
              kind: "decision-reject",
              decisionId,
              reason: "The principal explicitly rejected this outcome.",
            }) as const,
        ] as const,
      ]) {
        // The body varies per variant so each iteration proposes a distinct Decision instead of
        // replaying the identical prior action digest onto the already-adjudicated document.
        const proposal = await cell.run(
            { ...decisionProposal(), body: realizedDecisionBody(`Human consent ${variant}`) },
            proposer,
          ),
          decisionId = receiptJson(proposal).decisionId as string,
          action = adjudication(decisionId),
          approval = { consentBy: proposer.actor.principal.personId, consentAt, consentChannel: "chat" };
        for (const invalid of [
          { ...approval, consentBy: "another-person" },
          { ...approval, consentBy: proposer.actor.executor.id },
          { ...approval, consentAt: "not-a-time" },
          { ...approval, consentChannel: "email" },
          { consentBy: approval.consentBy },
        ]) {
          const result = await cell.run({ ...action, ...invalid }, binding);
          assert.equal(result.outcome, "op_rejected", JSON.stringify(result));
        }
        const accepted = await cell.run({ ...action, ...approval }, binding);
        assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
        eventIds.push(accepted.opId);
        const event = makeTaskEventReader({ repoId: "human-consent", rootDir }).readEvent(accepted.opId);
        assert.ok(
          event?.schema === "decision-event/v1" &&
            (event.type === "decision_accepted" || event.type === "decision_rejected"),
        );
        assert.deepEqual(event.actor, proposer.actor);
        const consent = event.payload.judgmentConsent;
        assert.deepEqual(
          { approvedBy: consent.approvedBy, recordedBy: consent.recordedBy, at: consent.at, channel: consent.channel },
          { approvedBy: approval.consentBy, recordedBy: proposer.actor.executor, at: consentAt, channel: "chat" },
        );
        assert.doesNotThrow(() => serializeCanonicalEvent(event));
        for (const patch of [
          { recordedBy: null },
          { approvedBy: "another-person" },
          { at: "bad" },
          { channel: "email" },
        ])
          assert.throws(() =>
            serializeCanonicalEvent({
              ...event,
              payload: { ...event.payload, judgmentConsent: { ...consent, ...patch } },
            }),
          );
        const again = await cell.run({ ...action, ...approval }, binding);
        assert.equal(again.outcome, "applied", JSON.stringify(again));
        assert.equal(again.opId, accepted.opId);
        assert.equal(again.revision, accepted.revision);
        const conflicting = await cell.run(
          action.kind === "decision-accept"
            ? { kind: "decision-reject", decisionId, reason: "The opposite adjudication must not land." }
            : {
                kind: "decision-accept",
                decisionId,
                rationale: "The opposite adjudication must not land.",
                judgmentOnlyRationale: "The opposite adjudication must not land.",
              },
          binding,
        );
        assert.equal(conflicting.outcome, "op_rejected", JSON.stringify(conflicting));
      }
      await cell.close();
      cell = await openRepoCell(options);
      for (const opId of eventIds) {
        const event = makeTaskEventReader({ repoId: "human-consent", rootDir }).readEvent(opId);
        assert.ok(
          event?.schema === "decision-event/v1" &&
            (event.type === "decision_accepted" || event.type === "decision_rejected"),
        );
        assert.deepEqual(event.payload.judgmentConsent.recordedBy, proposer.actor.executor);
        assert.equal(event.payload.judgmentConsent.at, consentAt);
        assert.doesNotThrow(() => serializeCanonicalEvent(event));
      }
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case3 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-direct-human-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
        repoId: workspaceId("direct-human-adjudication"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "direct-human-adjudication-test",
      }),
      human = withPolicyGroup(
        { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
        "admin",
      );
    try {
      for (const [variant, action] of [
        [
          "accept",
          (decisionId: string) => ({
            kind: "decision-accept" as const,
            decisionId,
            rationale: "The authenticated human accepts directly.",
            judgmentOnlyRationale: "Direct human judgment needs no separate consent record.",
          }),
        ],
        [
          "reject",
          (decisionId: string) => ({
            kind: "decision-reject" as const,
            decisionId,
            reason: "The authenticated human rejects directly.",
          }),
        ],
        [
          "defer",
          (decisionId: string) => ({
            kind: "decision-defer" as const,
            decisionId,
            reason: "The authenticated human defers directly.",
          }),
        ],
      ] as const) {
        const proposed = await cell.run(
            { ...decisionProposal(), body: realizedDecisionBody(`Direct human ${variant}`) },
            proposer,
          ),
          decisionId = receiptJson(proposed).decisionId as string,
          result = await cell.run(action(decisionId), human);
        assert.equal(result.outcome, "applied", JSON.stringify(result));
        const event = makeTaskEventReader({ repoId: "direct-human-adjudication", rootDir }).readEvent(result.opId);
        assert.ok(
          event?.schema === "decision-event/v1" &&
            (event.type === "decision_accepted" ||
              event.type === "decision_rejected" ||
              event.type === "decision_deferred"),
        );
        assert.equal(event.payload.judgmentConsent.approvedBy, undefined);
        assert.equal(event.payload.judgmentConsent.recordedBy, undefined);
      }
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case4 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-awaits-retry-"));
    initRepo(rootDir);
    let armed = false;
    const cell = await openRepoCell({
      repoId: workspaceId("decision-review-awaits-retry"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "decision-review-awaits-retry-test",
      killpoint: (point) => {
        if (armed && point === "before_response_write") {
          armed = false;
          throw new Error("interrupt after review publication");
        }
      },
    });
    try {
      const proposed = await cell.run(decisionProposal(), proposer),
        decisionId = receiptJson(proposed).decisionId as string,
        shown = receiptJson(await cell.run({ kind: "decision-show", decisionId, includeBody: true }, proposer))
          .decision as DecisionDocumentState & { readonly body: { readonly body: string } },
        { body, ...current } = shown,
        digest = decisionReviewContentDigest({ ...current, relations: [] }, body.body),
        reviewer = withPolicyGroup(
          { actor: { principal: { personId: "person-reviewer" }, executor: null }, source: "local" as const },
          "admin",
        ),
        action = {
          kind: "decision-review" as const,
          decisionId,
          reviewId: "review-retry",
          reviewContentDigest: digest,
          verdict: "changes_requested" as const,
          reason: "Retry must finish the notification write.",
          findings: [{ findingId: "finding-retry", text: "Complete the interrupted notification." }],
          evidenceChecked: [],
          reportRef: `decisions/decision-${decisionId}/artifacts/reports/retry.md`,
        };
      writeReport(rootDir, action.reportRef);
      armed = true;
      const interrupted = await cell.run(action, reviewer);
      assert.equal(interrupted.code, "publication_indeterminate", JSON.stringify(interrupted));
      assert.deepEqual(
        relationRows(await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer)),
        [],
      );

      const retried = await cell.run(action, reviewer);
      assert.equal(retried.outcome, "applied", JSON.stringify(retried));
      assert.equal(
        relationRows(await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer))[0]?.state,
        "active",
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case5 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-in-progress-")),
      repoId = workspaceId("decision-review-in-progress");
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "decision-review-in-progress-test",
    });
    try {
      const settingsUpdated = await cell.run(
        { kind: "settings-update", decisionReviewRequirement: "high", idempotencyKey: "decision-review-in-progress" },
        withPolicyGroup(
          { actor: { principal: proposer.actor.principal, executor: null }, source: "local" as const },
          "contributor",
        ),
      );
      assert.equal(settingsUpdated.outcome, "applied", JSON.stringify(settingsUpdated));
      const decisionId = receiptJson(await cell.run(decisionProposal(), proposer)).decisionId as string,
        digest = (
          receiptJson(await cell.run({ kind: "decision-show", decisionId, includeBody: true }, proposer)).decision as {
            readonly currentReviewContentDigest: `sha256:${string}`;
          }
        ).currentReviewContentDigest;
      const reviewers = await Promise.all(
        (
          [
            ["decision-review-a", "reviewer-a", "独立评审甲"],
            ["decision-review-b", "reviewer-b", undefined],
          ] as const
        ).map(async ([idempotencyKey, agentId, agentName]) => {
          const hash = createHash("sha256").update(`${repoId}\0${idempotencyKey}`).digest("hex"),
            dispatchId = `dispatch_${hash.slice(0, 24)}`,
            runtimeSessionId = `runtime_${hash.slice(24, 48)}`;
          const ingress = await cell.runtimeIngress(
            {
              kind: "event",
              type: "runtime_dispatch_requested",
              opId: `runtime-spawn-${hash.slice(0, 32)}`,
              payload: {
                dispatchId,
                runtimeSessionId,
                instanceId: "instance-1",
                installationId: "installation-1",
                kindId: "codex",
                dispatchKey: idempotencyKey,
                definitionSnapshotRef: `artifact:runtime-definition/${agentId}`,
                definitionSnapshot: {
                  schema: "agent-definition-snapshot/v1",
                  configVersion: 1,
                  instanceId: "instance-1",
                  installationId: "installation-1",
                  kindId: "codex",
                  providerId: "openai",
                  model: "review-model",
                  reasoningEffort: null,
                  endpointKind: "official",
                  baseUrlHash: null,
                  authMode: "subscription",
                },
                reviewTarget: { kind: "decision", decisionId, digest },
                agentId,
                ...(agentName ? { agentName } : {}),
              },
            },
            proposer,
          );
          assert.equal(ingress.outcome, "applied", JSON.stringify(ingress));
          const started = await cell.runtimeIngress(
            {
              kind: "event",
              type: "runtime_session_started",
              opId: `runtime-start-${hash.slice(0, 32)}`,
              payload: {
                runtimeSessionId,
                instanceId: "instance-1",
                installationId: "installation-1",
                kindId: "codex",
                definitionSnapshotRef: `artifact:runtime-definition/${agentId}`,
                launchGeneration: 1,
                attachable: false,
              },
            },
            proposer,
          );
          assert.equal(started.outcome, "applied", JSON.stringify(started));
          openDispatchStream(rootDir, {
            dispatchId,
            taskId: null,
            executionId: null,
            reviewTarget: { kind: "decision", decisionId, digest },
            runtimeSessionId,
            instanceId: "instance-1",
            startedAt: "2026-09-29T00:00:00.000Z",
            agentId,
            ...(agentName ? { agentName } : {}),
          });
          appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid: process.pid });
          return { dispatchId, reviewer: agentName ?? agentId };
        }),
      );
      const reviewersOf = async () =>
        (await cell.read("repo.agenda.read", { limit: 50 }, proposer)).decisionReviewInProgress.map(
          (row: { readonly decisionId: string; readonly reviewers: unknown }) => [row.decisionId, row.reviewers],
        );
      assert.deepEqual(await reviewersOf(), [
        [
          decisionId,
          [
            { ...reviewers[0], findingCount: null },
            { ...reviewers[1], findingCount: null },
          ],
        ],
      ]);
      const reportRef = `decisions/decision-${decisionId}/artifacts/reports/${reviewers[0]!.dispatchId}.md`;
      writeReport(rootDir, reportRef);
      const reviewed = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: `review-${reviewers[0]!.dispatchId}`,
          reviewContentDigest: digest,
          verdict: "approved",
          reason: "The current cut is acceptable.",
          findings: [],
          evidenceChecked: [],
          reportRef,
        },
        withPolicyGroup(
          { actor: { principal: { personId: "person-reviewer" }, executor: null }, source: "local" as const },
          "admin",
        ),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      assert.deepEqual(
        await reviewersOf(),
        [
          [
            decisionId,
            [
              { ...reviewers[0], findingCount: 0 },
              { ...reviewers[1], findingCount: null },
            ],
          ],
        ],
        "a recorded review reports its finding count; a reviewer still running reports none yet",
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case6 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-awaits-owned-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("decision-review-awaits-owned"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "decision-review-awaits-owned-test",
    });
    try {
      const decisionId = receiptJson(await cell.run(decisionProposal(), proposer)).decisionId as string,
        asked = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${decisionId}`,
            targetRef: `person/${proposer.actor.principal.personId}`,
            relationType: "awaits",
            rationale: "consent: Do you agree with this proposal?",
            expectedVersion: 0,
          },
          proposer,
        );
      assert.equal(asked.outcome, "applied", JSON.stringify(asked));
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(
        path.join(rootDir, "harness", "people.yaml"),
        JSON.stringify({
          schema: "harness-people/v1",
          people: [{ personId: "person-not-in-keycloak", roles: ["owner"] }],
        }),
      );
      const beforeUnknownPerson = makeTaskEventReader({ repoId: "decision-review-awaits-owned", rootDir }).readHead()
          .revision,
        unknownPerson = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${decisionId}`,
            targetRef: "person/person-not-in-keycloak",
            relationType: "awaits",
            rationale: "consent: This synthetic roster entry is not an identity.",
            expectedVersion: 0,
          },
          proposer,
        );
      assert.deepEqual(
        { outcome: unknownPerson.outcome, code: unknownPerson.code },
        {
          outcome: "op_rejected",
          code: "entity_not_found",
        },
      );
      assert.equal(
        makeTaskEventReader({ repoId: "decision-review-awaits-owned", rootDir }).readHead()?.revision,
        beforeUnknownPerson,
        "a retired people.yaml entry cannot create an identity witness or publish a relation",
      );
      const shown = receiptJson(await cell.run({ kind: "decision-show", decisionId, includeBody: true }, proposer))
          .decision as { readonly currentReviewContentDigest: `sha256:${string}` },
        reportRef = `decisions/decision-${decisionId}/artifacts/reports/changes-requested.md`;
      writeReport(rootDir, reportRef);
      const reviewed = await cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: "review-changes-requested",
          reviewContentDigest: shown.currentReviewContentDigest,
          verdict: "changes_requested",
          reason: "The proposal needs a correction.",
          findings: [{ findingId: "finding-1", text: "Name the correction before acceptance." }],
          evidenceChecked: [],
          reportRef,
        },
        withPolicyGroup(
          { actor: { principal: { personId: "person-reviewer" }, executor: null }, source: "local" as const },
          "admin",
        ),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const amended = await cell.run(
        {
          kind: "decision-amend",
          decisionId,
          reason: "Update content after the requested review changes.",
          standingPolicy: false,
          fulfillments: [],
          sets: [],
          appends: [],
          body: realizedDecisionBody("Review independence amended"),
        },
        proposer,
      );
      assert.equal(amended.outcome, "applied", JSON.stringify(amended));
      const ask = relationRows(
        await cell.run({ kind: "relation-list", entity: `decision/${decisionId}` }, proposer),
      ).find(({ relationType }) => relationType === "awaits");
      assert.deepEqual(
        { state: ask?.state, rationale: ask?.rationale },
        { state: "active", rationale: "consent: Do you agree with this proposal?" },
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  function decisionProposal() {
    return {
      kind: "decision-propose",
      body: realizedDecisionBody("Review independence"),
      jsonInput: JSON.stringify({
        title: "Review independence",
        question: "Should a separate agent review this proposal?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Require independent review" }],
        rejected: [{ id: "RJ1", text: "Allow self-review", whyNot: "It lacks executor-axis independence" }],
        claims: [{ id: "C1", text: "The reviewer is independent.", loadBearing: true }],
        fulfillments: [],
      }),
    } as const;
  }

  function receiptJson(receipt: { readonly evidence?: string }): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }

  function writeReport(rootDir: string, reportRef: string): void {
    const target = path.join(rootDir, "harness", ...reportRef.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "# Independent review\n\nThe current Decision cut was reviewed.\n");
  }

  function relationRows(receipt: { readonly evidence?: string }) {
    return (
      JSON.parse(String(receipt.evidence)) as {
        readonly rows: readonly {
          readonly relationId: string;
          readonly sourceRef: string;
          readonly targetRef: string;
          readonly relationType: string;
          readonly strength: string;
          readonly direction: string;
          readonly origin: string;
          readonly state: string;
          readonly rationale: string;
        }[];
      }
    ).rows;
  }

  function initRepo(rootDir: string): void {
    execFileSync("git", ["-C", rootDir, "init", "-q"]);
    execFileSync("git", ["-C", rootDir, "config", "user.name", "Decision Review Test"]);
    execFileSync("git", ["-C", rootDir, "config", "user.email", "decision-review@example.invalid"]);
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      "layout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  reviewIndependence: execution\n",
    );
    execFileSync("git", ["-C", rootDir, "add", "."]);
    execFileSync("git", ["-C", rootDir, "commit", "-qm", "base"]);
  }

  {
    const proposer = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-proposer" },
          executor: { kind: "agent" as const, id: "proposer-agent" },
        },
        source: "local" as const,
        authorizationBindingMode: "declared" as const,
      },
      "contributor",
    );
    const reviewer = withPolicyGroup(
      { actor: { principal: { personId: "person-reviewer" }, executor: null }, source: "local" as const },
      "admin",
    );
    const owner = withPolicyGroup({ ...proposer, actor: { ...proposer.actor, executor: null } }, "admin");

    case7 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-packet-file-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      const cell = await openRepoCell({
        repoId: workspaceId("decision-review-packet-file"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "decision-review-packet-file-test",
      });
      try {
        const proposed = await cell.run(decisionProposal(), proposer),
          decisionId = receiptJson(proposed).decisionId as string,
          digest = (
            receiptJson(await cell.run({ kind: "decision-show", decisionId }, owner)).decision as {
              readonly currentReviewContentDigest: `sha256:${string}`;
            }
          ).currentReviewContentDigest;
        const reportRef = `decisions/decision-${decisionId}/artifacts/reports/changes.md`;
        writePackage(rootDir, reportRef, "# Review\n\nOne finding.\n");
        const reviewed = await cell.run(
          {
            kind: "decision-review",
            decisionId,
            reviewId: "review-changes",
            reviewContentDigest: digest,
            verdict: "changes_requested",
            reason: "The claim lacks evidence.",
            findings: [{ findingId: "F1", text: "Claim C1 has no evidence." }],
            evidenceChecked: [],
            reportRef,
          },
          reviewer,
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));

        writePackage(
          rootDir,
          "harness/tmp/respond.json",
          JSON.stringify({
            responses: [
              {
                reviewId: "review-changes",
                findingId: "F1",
                disposition: "rebut",
                rationale: "The evidence lands in a follow-up.",
                amendmentRef: null,
              },
            ],
          }),
        );
        const responded = await cell.run(
          { kind: "decision-respond-review", decisionId, fromFile: "harness/tmp/respond.json" },
          proposer,
        );
        assert.equal(responded.outcome, "applied", JSON.stringify(responded));

        writePackage(
          rootDir,
          "harness/tmp/override.json",
          JSON.stringify({
            reviewContentDigest: digest,
            reviewIds: ["review-changes"],
            reason: "Owner accepts the risk.",
          }),
        );
        const overridden = await cell.run(
          { kind: "decision-override-review", decisionId, fromFile: "harness/tmp/override.json" },
          owner,
        );
        assert.equal(overridden.outcome, "applied", JSON.stringify(overridden));
      } finally {
        await cell.close();
      }
    };

    case8 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-review-category-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      const cell = await openRepoCell({
        repoId: workspaceId("decision-review-category"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "decision-review-category-test",
      });
      try {
        const decisionId = receiptJson(await cell.run(decisionProposal(), proposer)).decisionId as string,
          decision = receiptJson(await cell.run({ kind: "decision-show", decisionId }, owner)).decision as {
            readonly currentReviewContentDigest: `sha256:${string}`;
          },
          reportRef = `decisions/decision-${decisionId}/artifacts/reports/category.md`,
          packetRef = `decisions/decision-${decisionId}/artifacts/reports/category.json`,
          finding = {
            findingId: "F1",
            text: "Claim C1 has no evidence.",
            anchor: "claim/C1",
            category: "correctness",
            label: "Important",
            evidenceDigest: `sha256:${"a".repeat(64)}`,
            priorFindingRefs: ["review/prior/F1"],
          };
        writePackage(rootDir, reportRef, "# Review\n\nClaim C1 has no evidence.\n");
        writePackage(
          rootDir,
          packetRef,
          JSON.stringify({
            reviewId: "review-category",
            reviewContentDigest: decision.currentReviewContentDigest,
            verdict: "changes_requested",
            reason: "The claim lacks evidence.",
            findings: [finding],
            evidenceChecked: [],
            reportRef,
          }),
        );
        const reviewed = await cell.run(
          { kind: "decision-review", decisionId, fromFile: `harness/${packetRef}` },
          reviewer,
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const readback = receiptJson(await cell.run({ kind: "decision-show", decisionId }, owner)).decision as {
          readonly reviews: readonly { readonly findings: readonly unknown[] }[];
        };
        assert.deepEqual(readback.reviews[0]?.findings[0], finding);
      } finally {
        await cell.close();
      }
    };

    function decisionProposal() {
      return {
        kind: "decision-propose",
        body: realizedDecisionBody("Review packet file"),
        jsonInput: JSON.stringify({
          title: "Review packet file",
          question: "Do review follow-up commands read their packet file?",
          riskTier: "high",
          urgency: "high",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Read the packet file" }],
          rejected: [{ id: "RJ1", text: "Ignore the file", whyNot: "The command receives an empty payload" }],
          claims: [{ id: "C1", text: "The file is read.", loadBearing: true }],
          fulfillments: [],
        }),
      } as const;
    }

    function receiptJson(receipt: { readonly evidence?: string }): Record<string, unknown> {
      return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
    }

    function writePackage(rootDir: string, ref: string, content: string): void {
      const target = ref.startsWith("harness/")
        ? path.join(rootDir, ref)
        : path.join(rootDir, "harness", ...ref.split("/"));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }

    function initRepo(rootDir: string): void {
      execFileSync("git", ["-C", rootDir, "init", "-q"]);
      execFileSync("git", ["-C", rootDir, "config", "user.name", "Decision Review Test"]);
      execFileSync("git", ["-C", rootDir, "config", "user.email", "decision-review@example.invalid"]);
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(
        path.join(rootDir, "harness/harness.yaml"),
        "layout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  reviewIndependence: execution\n  decisionReviewRequirement: high\n",
      );
      execFileSync("git", ["-C", rootDir, "add", "."]);
      execFileSync("git", ["-C", rootDir, "commit", "-qm", "base"]);
    }
  }

  {
    const openRepoCell = openFencedRepoCell;
    const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0, source: "unix-socket-filesystem-owner-boundary" },
    } as unknown as DaemonAuthenticationContext;

    // The production shape after the Keycloak migration: the projection carries no person entities, so
    // an awaits edge can only target a person through the binding's identity witness.
    const ownerBinding = (personId: string, executorId: string) =>
        withPolicyGroup(
          {
            actor: { principal: { personId }, executor: { kind: "agent" as const, id: executorId } },
            source: "local" as const,
            authorizationBindingMode: "declared" as const,
          },
          "admin",
        ),
      reviewerBinding = (personId: string) =>
        withPolicyGroup({ actor: { principal: { personId }, executor: null }, source: "local" as const }, "maintainer");

    interface ReviewStage {
      readonly cell: Awaited<ReturnType<typeof openRepoCell>>;
      readonly owner: ReturnType<typeof ownerBinding>;
      readonly reviewer: ReturnType<typeof reviewerBinding>;
      readonly decisionId: string;
      readonly rootDir: string;
    }

    async function stageDecision(reviewId: string): Promise<ReviewStage> {
      const rootDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-decision-person-witness-"))),
        repoId = workspaceId(`decision-person-witness-${reviewId}`),
        stateRoot = path.join(rootDir, "writer-epochs"),
        authority = openPersistentWriterEpoch({ stateRoot, holderId: "decision-person-witness-test" });
      let lease: ReturnType<typeof authority.acquire>;
      try {
        lease = authority.acquire(repoId);
      } finally {
        authority.close();
      }
      const owner = ownerBinding("person-owner", "owner-agent"),
        reviewer = reviewerBinding("person-reviewer");
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        execFileSync("git", ["-C", rootDir, "init", "-q"]);
        execFileSync("git", ["-C", rootDir, "config", "user.name", "Decision Person Witness Test"]);
        execFileSync("git", ["-C", rootDir, "config", "user.email", "witness@example.invalid"]);
        writeFileSync(path.join(rootDir, "README.md"), "# Project\n");
        execFileSync("git", ["-C", rootDir, "add", "README.md"]);
        execFileSync("git", ["-C", rootDir, "commit", "-qm", "project base"]);
        cell = await openRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "decision-person-witness-test",
          bootstrap: {
            ...resolveRepoBootstrap({ rootDir, repoId, personId: "person-owner", displayName: "Owner" }, auth),
            actor: owner.actor,
            identityAuthorization: owner.identityAuthorization,
          },
          defaultWriterEpochFence: {
            schema: "harness-writer-epoch-fence/v1",
            stateRoot,
            repoId,
            epoch: lease.epoch,
            holderId: lease.holderId,
          },
        });
        const proposed = await cell.run(decisionProposal(), owner);
        assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
        const decisionId = receiptJson(proposed).decisionId as string,
          shown = receiptJson(await cell.run({ kind: "decision-show", decisionId }, owner)).decision as {
            readonly currentReviewContentDigest: `sha256:${string}`;
          },
          // A dispatched-style reviewId reports at the stem without its "review-" prefix.
          stem = reviewId.startsWith("review-") ? reviewId.slice("review-".length) : reviewId,
          reportRef = `decisions/decision-${decisionId}/artifacts/reports/${stem}.md`,
          reportPath = path.join(rootDir, "harness", ...reportRef.split("/"));
        mkdirSync(path.dirname(reportPath), { recursive: true });
        writeFileSync(reportPath, "# Review\n\nCorrections are needed.\n");
        const packetPath = path.join(
          rootDir,
          "harness",
          "decisions",
          `decision-${decisionId}`,
          "artifacts",
          "reports",
          `${stem}.json`,
        );
        writeFileSync(
          packetPath,
          JSON.stringify({
            reviewId,
            reviewContentDigest: shown.currentReviewContentDigest,
            verdict: "changes_requested",
            reason: "The proposal needs named corrections.",
            findings: [{ findingId: "finding-1", text: "Name the first correction." }],
            evidenceChecked: [],
            reportRef,
          }),
        );
        return { cell, owner, reviewer, decisionId, rootDir };
      } catch (error) {
        await cell?.close();
        removeTempRepository(rootDir);
        throw error;
      }
    }

    async function closeStage(stage: ReviewStage): Promise<void> {
      await stage.cell.close();
      removeTempRepository(stage.rootDir);
    }

    case9 = async () => {
      const stage = await stageDecision("review-from-file");
      try {
        const reviewed = await stage.cell.run(
          {
            kind: "decision-review",
            decisionId: stage.decisionId,
            fromFile: `harness/decisions/decision-${stage.decisionId}/artifacts/reports/from-file.json`,
          },
          stage.reviewer,
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        writeFileSync(
          path.join(
            stage.rootDir,
            "harness",
            "decisions",
            `decision-${stage.decisionId}`,
            "artifacts",
            "reports",
            "respond.json",
          ),
          JSON.stringify({
            responses: [
              {
                reviewId: "review-from-file",
                findingId: "finding-1",
                disposition: "rebut",
                rationale: "The correction conflicts with the chosen tradeoff.",
                amendmentRef: null,
              },
            ],
          }),
        );
        const responded = await stage.cell.run(
          {
            kind: "decision-respond-review",
            decisionId: stage.decisionId,
            fromFile: `harness/decisions/decision-${stage.decisionId}/artifacts/reports/respond.json`,
          },
          stage.owner,
        );
        assert.equal(responded.outcome, "applied", JSON.stringify(responded));
        const awaits = (
          JSON.parse(
            String(
              (await stage.cell.run({ kind: "relation-list", entity: `decision/${stage.decisionId}` }, stage.owner))
                .evidence,
            ),
          ) as {
            readonly rows: readonly {
              readonly relationType: string;
              readonly targetRef: string;
              readonly state: string;
            }[];
          }
        ).rows.filter(({ relationType }) => relationType === "awaits");
        assert.deepEqual(
          awaits.map(({ targetRef, state }) => ({ targetRef, state })),
          [{ targetRef: "person/person-owner", state: "active" }],
        );
      } finally {
        await closeStage(stage);
      }
    };

    case10 = async () => {
      const stage = await stageDecision("review-direct");
      try {
        const shown = receiptJson(
            await stage.cell.run({ kind: "decision-show", decisionId: stage.decisionId }, stage.owner),
          ).decision as { readonly currentReviewContentDigest: `sha256:${string}` },
          reportRef = `decisions/decision-${stage.decisionId}/artifacts/reports/direct.md`;
        writeFileSync(
          path.join(stage.rootDir, "harness", ...reportRef.split("/")),
          "# Review\n\nA correction is needed.\n",
        );
        const reviewed = await stage.cell.run(
          {
            kind: "decision-review",
            decisionId: stage.decisionId,
            reviewId: "review-direct",
            reviewContentDigest: shown.currentReviewContentDigest,
            verdict: "changes_requested",
            reason: "The proposal needs a named correction.",
            findings: [{ findingId: "finding-1", text: "Name the correction before acceptance." }],
            evidenceChecked: [],
            reportRef,
          },
          stage.reviewer,
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const packet = (responses: unknown) =>
            stage.cell.run(
              {
                kind: "decision-respond-review",
                decisionId: stage.decisionId,
                jsonInput: JSON.stringify({ responses }),
              },
              stage.owner,
            ),
          invalidFields = await packet([
            { reviewId: "review-direct", findingId: "finding-1", disposition: "accepted", text: "Wrong field names." },
          ]);
        assert.equal(invalidFields.outcome, "op_rejected", JSON.stringify(invalidFields));
        assert.equal(invalidFields.code, "invalid_command", JSON.stringify(invalidFields));
        assert.match(
          String(invalidFields.rejectionExplanation ?? invalidFields.evidence ?? ""),
          /responses\[0\]\.disposition/u,
          "the rejection must name the invalid field, not a missing finding",
        );
        const missingFinding = await packet([
          {
            reviewId: "review-direct",
            findingId: "finding-absent",
            disposition: "adopt",
            rationale: "Fields are valid, so this surfaces the existence judgment.",
            amendmentRef: null,
          },
        ]);
        assert.equal(missingFinding.code, "invalid_transition", JSON.stringify(missingFinding));
        assert.match(
          String(missingFinding.rejectionExplanation ?? missingFinding.evidence ?? ""),
          /review-direct\/finding-absent does not exist/u,
        );
        const unknownField = await packet([
          {
            reviewId: "review-direct",
            findingId: "finding-1",
            disposition: "adopt",
            rationale: "Every known field is valid; only the unknown field is wrong.",
            amendmentRef: null,
            text: "Not a response field.",
          },
        ]);
        assert.equal(unknownField.code, "invalid_command", JSON.stringify(unknownField));
        assert.match(
          String(unknownField.rejectionExplanation ?? unknownField.evidence ?? ""),
          /responses\[0\] does not accept text/u,
        );
        const omittedAmendmentRef = await packet([
          {
            reviewId: "review-direct",
            findingId: "finding-1",
            disposition: "adopt",
            rationale: "An omitted amendmentRef normalizes to null.",
          },
        ]);
        assert.equal(omittedAmendmentRef.outcome, "applied", JSON.stringify(omittedAmendmentRef));
        const malformedFinding = await stage.cell.run(
          {
            kind: "decision-review",
            decisionId: stage.decisionId,
            reviewId: "review-malformed",
            reviewContentDigest: shown.currentReviewContentDigest,
            verdict: "changes_requested",
            reason: "The finding item itself is malformed.",
            findings: [{ findingId: "finding-2" }],
            evidenceChecked: [],
            reportRef,
          },
          stage.reviewer,
        );
        assert.equal(malformedFinding.code, "invalid_command", JSON.stringify(malformedFinding));
        assert.match(
          String(malformedFinding.rejectionExplanation ?? malformedFinding.evidence ?? ""),
          /findings\[0\]\.text is required/u,
        );
      } finally {
        await closeStage(stage);
      }
    };

    function decisionProposal() {
      return {
        kind: "decision-propose",
        body: realizedDecisionBody("Person witness review"),
        jsonInput: JSON.stringify({
          title: "Person witness review",
          question: "Can a review await target the proposal owner without a person entity?",
          riskTier: "high",
          urgency: "high",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Resolve the owner through the identity witness" }],
          rejected: [{ id: "RJ1", text: "Materialize person entities", whyNot: "People live in Keycloak" }],
          claims: [{ id: "C1", text: "The awaits edge can target the owner.", loadBearing: true }],
          fulfillments: [],
        }),
      } as const;
    }

    function receiptJson(receipt: { readonly evidence?: string }): Record<string, unknown> {
      return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
    }
  }
  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9, case10 };
}
