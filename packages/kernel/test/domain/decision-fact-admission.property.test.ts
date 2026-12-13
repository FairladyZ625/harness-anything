// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  AuthorizationScopeMismatchError,
  actionAuthorizationTarget,
  actorAuthorizationRef,
  createWriteAuthorizationBoundary,
  isAuthorizationScopeMismatch,
  resourceScopeForAuthorizedWrite,
} from "../../src/domain/authorization-capability.ts";
import { assertDecisionAdmissionAtCut } from "../../src/domain/decision-admission.ts";
import { compileDecisionWrite, reduceDecisionDocument } from "../../src/domain/decision-event-document.ts";
import { assertFactAdmissionAtCut } from "../../src/domain/fact-admission.ts";
import {
  compileFactArchiveWrite,
  compileFactUnarchiveWrite,
  compileFactWrite,
  type FactEventDraftV1,
} from "../../src/domain/fact-event.ts";
import { sha256Text, stableStringify } from "../../src/integrity/stable-hash.ts";

const actor = {
  principal: { personId: "person-l0-pbt" },
  executor: { kind: "agent" as const, id: "agent-l0-pbt" },
};
const arbiter = {
  principal: { personId: "person-arbiter" },
  executor: null,
};
const provenance = [
  {
    runtime: "unavailable" as const,
    sessionId: null,
    transcriptReachability: "unavailable" as const,
    boundAt: "2026-09-01T00:00:00.000Z",
  },
];

function stamp(rev: number, who = actor) {
  return {
    workspaceRevision: rev,
    opId: `op-l0-${rev}`,
    eventId: `ev-l0-${rev}`,
    occurredAt: new Date(Date.UTC(2026, 8, 1, 0, rev)).toISOString(),
    actor: who,
    source: "local" as const,
  };
}

function makeProposedDecision() {
  return compileDecisionWrite({
    currentDecision: null,
    currentDocument: null,
    currentRelations: [],
    decisionReviewRequirement: "off",
    event: {
      ...stamp(1),
      schema: "decision-event/v1",
      decisionId: "dec_L0_PBT",
      type: "decision_proposed",
      payload: {
        title: "Initial title",
        question: "Approve?",
        riskTier: "low",
        urgency: "low",
        decisionClass: "ordinary",
        vertical: "software/coding",
        preset: "standard-task",
        appliesTo: { modules: ["kernel"], productLines: [] },
        chosen: [{ id: "CH1", text: "Adopt" }],
        rejected: [{ id: "RJ1", text: "Skip", whyNot: "Unsafe" }],
        body: "# Initial\n\n## 背景\n\nNeed decision.\n\n## 权衡\n\nAdopt vs skip.\n\n## 结论\n\nAdopt.\n",
        claims: [{ id: "C1", text: "Invariant holds", loadBearing: true, fulfillment: null }],
        fulfillments: [],
        relations: [],
        provenance,
      },
    },
  });
}

test("decision admission guards standing policy, claims, reviews, and amendment digests", () => {
  const proposed = makeProposedDecision();
  const doc = reduceDecisionDocument(null, proposed.event);
  assert.ok(doc);
  const docClaim = proposed.event.payload.decisionDocumentClaim;
  const currentDocument = { blobSha256: docClaim.sha256, body: proposed.body };

  const acceptStandingEmptyScope = compileDecisionWrite({
    currentDecision: { ...doc, appliesTo: { modules: [], productLines: [] } },
    currentDocument,
    currentRelations: [],
    decisionReviewRequirement: "off",
    approval: { approvedBy: "person-arbiter", at: stamp(2).occurredAt, channel: "cli" },
    event: {
      ...stamp(2, arbiter),
      schema: "decision-event/v1",
      decisionId: "dec_L0_PBT",
      type: "decision_accepted",
      payload: {
        rationale: "Accept",
        judgmentOnlyRationale: "Fixture standing policy test",
        standingPolicy: true,
        fulfillments: [],
        provenance,
      },
    },
  }).event;

  assert.throws(
    () =>
      assertDecisionAdmissionAtCut(
        {
          document: { ...doc, appliesTo: { modules: [], productLines: [] } },
          hasSupersedes: false,
          relations: [],
        },
        acceptStandingEmptyScope,
      ),
    /Standing policy acceptance requires a non-empty applies_to scope/u,
  );

  const acceptMissingClaim = compileDecisionWrite({
    currentDecision: doc,
    currentDocument,
    currentRelations: [],
    decisionReviewRequirement: "off",
    approval: { approvedBy: "person-arbiter", at: stamp(2).occurredAt, channel: "cli" },
    event: {
      ...stamp(2, arbiter),
      schema: "decision-event/v1",
      decisionId: "dec_L0_PBT",
      type: "decision_accepted",
      payload: {
        rationale: "Accept",
        judgmentOnlyRationale: "Fixture missing claim test",
        standingPolicy: false,
        fulfillments: [{ claimId: "MISSING", mode: "delivered", ref: "x" }],
        provenance,
      },
    },
  }).event;

  assert.throws(
    () => assertDecisionAdmissionAtCut({ document: doc, hasSupersedes: false, relations: [] }, acceptMissingClaim),
    /Claim MISSING does not exist/u,
  );

  const withFulfilledClaim = {
    ...doc,
    claims: [{ id: "C1", text: "Invariant holds", loadBearing: true, fulfillment: "delivered" as const }],
  };
  const acceptConflictClaim = compileDecisionWrite({
    currentDecision: withFulfilledClaim,
    currentDocument,
    currentRelations: [],
    decisionReviewRequirement: "off",
    approval: { approvedBy: "person-arbiter", at: stamp(2).occurredAt, channel: "cli" },
    event: {
      ...stamp(2, arbiter),
      schema: "decision-event/v1",
      decisionId: "dec_L0_PBT",
      type: "decision_accepted",
      payload: {
        rationale: "Accept",
        judgmentOnlyRationale: "Fixture conflict claim test",
        standingPolicy: false,
        fulfillments: [{ claimId: "C1", mode: "superseded", ref: "x" }],
        provenance,
      },
    },
  }).event;
  assert.throws(
    () =>
      assertDecisionAdmissionAtCut(
        { document: withFulfilledClaim, hasSupersedes: false, relations: [] },
        acceptConflictClaim,
      ),
    /already has fulfillment delivered/u,
  );

  // Supersede proposed without active supersedes relation
  assert.throws(
    () =>
      assertDecisionAdmissionAtCut({ document: doc, hasSupersedes: false, relations: [] }, {
        ...stamp(2, arbiter),
        schema: "decision-event/v1",
        decisionId: "dec_L0_PBT",
        type: "decision_superseded",
        payload: {
          supersededByDecisionId: "dec_NEW",
          rationale: "Superseded",
          decisionDocumentClaim: docClaim,
          baseDocumentSha256: docClaim.sha256,
        },
      } as Parameters<typeof assertDecisionAdmissionAtCut>[1]),
    /only with an active supersedes Relation/u,
  );

  // Claim declaration & review response guards
  assert.throws(
    () =>
      assertDecisionAdmissionAtCut({ document: { ...doc, state: "retired" }, hasSupersedes: false, relations: [] }, {
        ...stamp(2),
        schema: "decision-event/v1",
        decisionId: "dec_L0_PBT",
        type: "decision_claim_declared",
        payload: { claimId: "C2", text: "New", loadBearing: false },
      } as Parameters<typeof assertDecisionAdmissionAtCut>[1]),
    /Claims require proposed or in_effect state/u,
  );
  assert.throws(
    () =>
      assertDecisionAdmissionAtCut({ document: doc, hasSupersedes: false, relations: [] }, {
        ...stamp(2),
        schema: "decision-event/v1",
        decisionId: "dec_L0_PBT",
        type: "decision_claim_declared",
        payload: { claimId: "C1", text: "Dup", loadBearing: false },
      } as Parameters<typeof assertDecisionAdmissionAtCut>[1]),
    /Claim C1 already exists/u,
  );
  assert.throws(
    () =>
      assertDecisionAdmissionAtCut({ document: { ...doc, state: "in_effect" }, hasSupersedes: false, relations: [] }, {
        ...stamp(2),
        schema: "decision-event/v1",
        decisionId: "dec_L0_PBT",
        type: "decision_review_responded",
        payload: { reviewId: "rev-1", findingId: "F1", disposition: "adopt", rationale: "ok" },
      } as Parameters<typeof assertDecisionAdmissionAtCut>[1]),
    /requires proposed state/u,
  );

  // Audited amendment mismatch guards
  const nextTitle = "Updated title";
  const prevSnapshot = {
    appliesTo: doc.appliesTo,
    title: doc.title,
    decisionClass: doc.decisionClass,
    chosen: doc.chosen,
    rejected: doc.rejected,
    claims: doc.claims,
  };
  const nextSnapshot = { ...prevSnapshot, title: nextTitle };
  assert.throws(
    () =>
      assertDecisionAdmissionAtCut({ document: { ...doc, state: "in_effect" }, hasSupersedes: false, relations: [] }, {
        ...stamp(3, actor),
        schema: "decision-event/v1",
        decisionId: "dec_L0_PBT",
        type: "decision_amended",
        payload: {
          fields: ["title"],
          reason: "Clarify title",
          previous: prevSnapshot,
          next: nextSnapshot,
          body: null,
          decisionDocumentClaim: docClaim,
          baseDocumentSha256: docClaim.sha256,
          amendment: {
            schema: "decision-amendment/v1",
            amendmentId: "dam_1",
            fields: ["title"],
            reason: "Clarify title",
            amendedAt: stamp(3).occurredAt,
            actor,
            changes: [
              {
                field: "title",
                beforeDigest: `sha256:${sha256Text(stableStringify(prevSnapshot.title))}`,
                afterDigest: `sha256:${sha256Text(stableStringify(nextSnapshot.title))}`,
              },
            ],
          },
        },
      } as Parameters<typeof assertDecisionAdmissionAtCut>[1]),
    /requires recorded owner consent/u,
  );

  assert.throws(
    () =>
      assertDecisionAdmissionAtCut({ document: doc, hasSupersedes: false, relations: [] }, {
        ...stamp(3, actor),
        schema: "decision-event/v1",
        decisionId: "dec_L0_PBT",
        type: "decision_amended",
        payload: {
          fields: ["chosen"], // mismatched declared vs changed ("title")
          reason: "Clarify title",
          previous: prevSnapshot,
          next: nextSnapshot,
          body: null,
          decisionDocumentClaim: docClaim,
          baseDocumentSha256: docClaim.sha256,
          amendment: {
            schema: "decision-amendment/v1",
            amendmentId: "dam_1",
            fields: ["chosen"],
            reason: "Clarify title",
            amendedAt: stamp(3).occurredAt,
            actor,
            changes: [],
          },
        },
      } as Parameters<typeof assertDecisionAdmissionAtCut>[1]),
    /Amendment fields must exactly name/u,
  );
});

test("fact admission enforces record, archive, unarchive, reclassify immutability, and domain type registration", () => {
  const draft: FactEventDraftV1 = {
    ...stamp(1),
    schema: "fact-event/v1",
    factId: "F-11223344",
    taskId: "task_abc",
    type: "fact_recorded",
    payload: {
      statement: "Observed latency",
      evidenceSource: "bench/run.json",
      observedAt: "2026-09-01T00:00:00.000Z",
      observedCommit: "a".repeat(40),
      confidence: "high",
      memoryClass: "semantic",
      memoryTags: ["perf"],
      domainTypes: ["slo-observation"],
      provenance,
    },
  };
  assert.throws(
    () => assertFactAdmissionAtCut({ row: null, domainTypes: [], relations: [] }, draft),
    /Fact domain type slo-observation is not registered/u,
  );

  const domainTypes = [{ domainType: "slo-observation", registeredByFactId: "F-00000001" }];
  const compiled = compileFactWrite({
    event: { ...draft, payload: { ...draft.payload, domainTypes: undefined } },
  }).event;
  const row = {
    factId: compiled.factId,
    taskId: compiled.taskId ?? null,
    statement: compiled.payload.statement,
    evidenceSource: compiled.payload.evidenceSource,
    observedAt: compiled.payload.observedAt,
    observedCommit: compiled.payload.observedCommit ?? null,
    confidence: compiled.payload.confidence,
    memoryClass: compiled.payload.memoryClass,
    memoryTags: compiled.payload.memoryTags,
    domainTypes: [],
    archived: false,
    archiveReason: null,
    workspaceRevision: 1,
    provenance,
  };

  // Duplicate record rejected
  assert.throws(() => assertFactAdmissionAtCut({ row, domainTypes, relations: [] }, compiled), /already exists/u);

  // Archive / unarchive state machine
  const archived = compileFactArchiveWrite({
    event: {
      ...compiled,
      ...stamp(2),
      type: "fact_archived",
      payload: { ...compiled.payload, archiveReason: "stale" },
    },
    retiredDocumentSha256: compiled.payload.factsDocumentClaim!.sha256,
  }).event;
  assert.throws(() => assertFactAdmissionAtCut({ row: null, domainTypes, relations: [] }, archived), /does not exist/u);
  assert.throws(
    () => assertFactAdmissionAtCut({ row: { ...row, archived: true }, domainTypes, relations: [] }, archived),
    /already archived/u,
  );
  const unarchived = compileFactUnarchiveWrite({
    event: {
      ...compiled,
      ...stamp(3),
      type: "fact_unarchived",
      payload: { ...compiled.payload, archiveReason: "stale" },
    },
    document: { ...row, state: "standing" },
  }).event;
  assert.throws(
    () => assertFactAdmissionAtCut({ row: { ...row, archived: false }, domainTypes, relations: [] }, unarchived),
    /is not archived/u,
  );

  // Reclassification immutability across fields
  const reclassify = { ...compiled, ...stamp(4), type: "fact_reclassified" as const };
  assert.throws(
    () => assertFactAdmissionAtCut({ row: { ...row, archived: true }, domainTypes, relations: [] }, reclassify),
    /is archived; unarchive it/u,
  );
  assert.throws(
    () =>
      assertFactAdmissionAtCut(
        { row, domainTypes, relations: [] },
        { ...reclassify, payload: { ...reclassify.payload, statement: "Tampered" } },
      ),
    /reclassification changed observation data/u,
  );
  assert.throws(
    () =>
      assertFactAdmissionAtCut(
        { row, domainTypes, relations: [] },
        { ...reclassify, payload: { ...reclassify.payload, registersDomainType: "slo-observation" } },
      ),
    /is already registered/u,
  );
  assert.doesNotThrow(() => assertFactAdmissionAtCut({ row, domainTypes, relations: [] }, reclassify));
});

test("fast-check property: fact archive/unarchive transitions preserve admissibility", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("archive", "unarchive", "reclassify"), { minLength: 1, maxLength: 25 }),
      (ops) => {
        const base = compileFactWrite({
          event: {
            ...stamp(1),
            schema: "fact-event/v1",
            factId: "F-AABBCCDD",
            taskId: "task_pbt",
            type: "fact_recorded",
            payload: {
              statement: "PBT fact",
              evidenceSource: "pbt",
              observedAt: "2026-09-01T00:00:00.000Z",
              observedCommit: "b".repeat(40),
              confidence: "medium",
              memoryClass: "semantic",
              memoryTags: [],
              provenance,
            },
          },
        }).event;
        let archived = false;
        let rev = 1;
        for (const op of ops) {
          rev += 1;
          const row = {
            factId: base.factId,
            taskId: base.taskId ?? null,
            statement: base.payload.statement,
            evidenceSource: base.payload.evidenceSource,
            observedAt: base.payload.observedAt,
            observedCommit: base.payload.observedCommit ?? null,
            confidence: base.payload.confidence,
            memoryClass: base.payload.memoryClass,
            memoryTags: base.payload.memoryTags,
            domainTypes: [],
            archived,
            archiveReason: archived ? "reason" : null,
            workspaceRevision: rev,
            provenance,
          };
          if (op === "archive") {
            const ev = compileFactArchiveWrite({
              event: {
                ...base,
                ...stamp(rev),
                type: "fact_archived",
                payload: { ...base.payload, archiveReason: "r" },
              },
              retiredDocumentSha256: base.payload.factsDocumentClaim!.sha256,
            }).event;
            if (archived) assert.throws(() => assertFactAdmissionAtCut({ row, domainTypes: [], relations: [] }, ev));
            else {
              assertFactAdmissionAtCut({ row, domainTypes: [], relations: [] }, ev);
              archived = true;
            }
          } else if (op === "unarchive") {
            const ev = compileFactUnarchiveWrite({
              event: {
                ...base,
                ...stamp(rev),
                type: "fact_unarchived",
                payload: { ...base.payload, archiveReason: "r" },
              },
              document: { ...row, state: archived ? "archived" : "standing" },
            }).event;
            if (!archived) assert.throws(() => assertFactAdmissionAtCut({ row, domainTypes: [], relations: [] }, ev));
            else {
              assertFactAdmissionAtCut({ row, domainTypes: [], relations: [] }, ev);
              archived = false;
            }
          } else {
            const ev = { ...base, ...stamp(rev), type: "fact_reclassified" as const };
            if (archived) assert.throws(() => assertFactAdmissionAtCut({ row, domainTypes: [], relations: [] }, ev));
            else assertFactAdmissionAtCut({ row, domainTypes: [], relations: [] }, ev);
          }
        }
      },
    ),
    { seed: 0x5a7fc319, numRuns: 50 },
  );
});

test("authorization-capability rejects malformed actor, writerEpoch, and every mismatched scope field", async () => {
  assert.equal(isAuthorizationScopeMismatch(new AuthorizationScopeMismatchError("repoId")), true);
  assert.equal(isAuthorizationScopeMismatch({ code: "authorization_scope_mismatch" }), true);
  assert.equal(isAuthorizationScopeMismatch({ code: "other" }), false);
  assert.equal(isAuthorizationScopeMismatch(null), false);

  assert.equal(actorAuthorizationRef({ principal: { personId: "p1" }, executor: null }), '["p1",null,null]');
  assert.equal(
    actorAuthorizationRef({ principal: { personId: "p1" }, executor: { kind: "agent", id: "a1" } }),
    '["p1","agent","a1"]',
  );

  assert.throws(
    () =>
      resourceScopeForAuthorizedWrite({
        action: "task-create",
        repoId: "repo1",
        targetEntityRef: "task/t1",
        actor: { principal: { personId: "" }, executor: null },
      }),
    AuthorizationScopeMismatchError,
  );
  assert.throws(
    () =>
      resourceScopeForAuthorizedWrite({
        action: "task-create",
        repoId: "repo1",
        targetEntityRef: "task/t1",
        actor: { principal: { personId: "p1" }, executor: { kind: "human" as "agent", id: "x" } },
      }),
    AuthorizationScopeMismatchError,
  );
  assert.throws(
    () =>
      resourceScopeForAuthorizedWrite({
        action: "task-create",
        repoId: "repo1",
        targetEntityRef: "task/t1",
        actor,
        writerEpoch: -1,
      }),
    AuthorizationScopeMismatchError,
  );
  assert.throws(
    () =>
      resourceScopeForAuthorizedWrite({
        action: " ",
        repoId: "repo1",
        targetEntityRef: "task/t1",
        actor,
      }),
    AuthorizationScopeMismatchError,
  );

  assert.equal(actionAuthorizationTarget({ entityRef: "decision/dec_1" }), "decision/dec_1");
  assert.equal(actionAuthorizationTarget({ taskId: "task_1" }), "task/task_1");
  assert.equal(actionAuthorizationTarget({}), "settings/repository");

  const boundary = createWriteAuthorizationBoundary(
    () => ({ outcome: "allowed" as const }),
    () => ({
      action: "task-create",
      repoId: "repo-1",
      tenantId: "t-1",
      projectId: "p-1",
      targetEntityRef: "task/task-1",
      actor,
      claimFence: "fence-1",
      writerEpoch: 7,
    }),
  );
  const { capability } = await boundary.authorize({});
  assert.ok(capability);
  const baseScope = {
    action: "task-create",
    repoId: "repo-1",
    tenantId: "t-1",
    projectId: "p-1",
    targetEntityRef: "task/task-1",
    actor,
    claimFence: "fence-1",
    writerEpoch: 7,
  };
  for (const [field, override] of [
    ["action", { action: "task-start" }],
    ["tenantId", { tenantId: "t-2" }],
    ["projectId", { projectId: "p-2" }],
    ["repoId", { repoId: "repo-2" }],
    ["targetEntityRef", { targetEntityRef: "task/task-2" }],
    ["actorRef", { actor: arbiter }],
    ["claimFence", { claimFence: "fence-2" }],
    ["writerEpoch", { writerEpoch: 8 }],
  ] as const) {
    const check = { ...baseScope, ...override };
    assert.throws(
      () =>
        boundary.commit(
          capability,
          { ...check, actorRef: actorAuthorizationRef(check.actor) } as Parameters<typeof boundary.commit>[1],
          () => "never",
        ),
      (err) => isAuthorizationScopeMismatch(err) && (err as AuthorizationScopeMismatchError).field === field,
    );
  }
  assert.equal(
    boundary.commit(capability, { ...baseScope, actorRef: actorAuthorizationRef(baseScope.actor) }, () => "ok"),
    "ok",
  );
});
