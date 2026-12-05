// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskEventReader, makeTaskProjectionReader } from "@harness-anything/storage";
import {
  deriveRelationId,
  INITIAL_SETTINGS_V1,
  repositorySettings,
  type TaskProjection,
} from "@harness-anything/kernel";
import { makeEntityActionCatalogExecutor } from "@harness-anything/application/commands";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { serializeFleetAction } from "@harness-anything/cli/internal/daemon/fleet-payload-serializer";
import { assembleTaskCausalContext } from "../src/daemon-host/dispatch-causal-context.ts";
import { parseFleetFrame } from "../src/daemon-host/fleet/command-protocol.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const proposer = withPolicyGroup(
    {
      actor: { principal: { personId: "person-proposer" }, executor: { kind: "agent", id: "codex" } } as const,
      source: "local" as const,
    },
    "contributor",
  ),
  arbiter = withPolicyGroup(
    withPolicyGroup(
      { actor: { principal: { personId: "person-arbiter" }, executor: null } as const, source: "local" as const },
      "maintainer",
    ),
    "contributor",
  );

test("Decision F06 surface preserves amend, transition, relation, repin, validation, distill, and cold rebuild semantics", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-surface-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("decision-surface"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "decision-surface-test",
    now: monotonicClock(),
  });
  try {
    assert.equal(
      (await cell.run({ kind: "task-create", taskId: "task-evidence", title: "Decision evidence" }, proposer)).outcome,
      "applied",
    );
    const emptyRepin = await cell.run(
      { kind: "decision-repin", all: true, migrationEvidence: "task/task-evidence/preflight" },
      proposer,
    );
    assert.equal(emptyRepin.outcome, "no_changes");
    assert.equal(emptyRepin.status, "settled_no_write");
    assert.equal(emptyRepin.acceptance, null);
    assert.equal(emptyRepin.proof, undefined);
    const proposed = await cell.run(proposal("Lifecycle surface"), proposer),
      decisionId = receiptJson(proposed).decisionId as string,
      oldIdentity = {
        source: `decision/${decisionId}/C1`,
        target: "task/task-evidence",
        type: "derives" as const,
        direction: "directed" as const,
      },
      oldRelationId = deriveRelationId(oldIdentity);
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const policyDenied = await cell.run(
      {
        kind: "decision-amend",
        decisionId,
        reason: "Verify that Decision amendment still requires Policy authorization.",
        title: "Unauthorized correction",
        standingPolicy: false,
        fulfillments: [],
        sets: [],
        appends: [],
      },
      withPolicyGroup(
        {
          actor: { principal: { personId: "person-decision-viewer" }, executor: null },
          source: "local" as const,
        },
        "viewer",
      ),
    );
    assert.deepEqual(
      { outcome: policyDenied.outcome, code: policyDenied.code },
      { outcome: "op_rejected", code: "authorization_denied" },
    );
    const related = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: oldIdentity.source,
        targetRef: oldIdentity.target,
        relationType: oldIdentity.type,
        rationale: "The Decision owns the evidence delivery.",
        expectedVersion: 0,
      },
      proposer,
    );
    assert.equal(related.outcome, "applied", JSON.stringify(related));
    const validatedAfterRelate = await cell.run({ kind: "decision-validate", decisionId }, proposer),
      validationAfterRelate = receiptJson(validatedAfterRelate) as {
        rows: readonly { readonly valid: boolean; readonly errors: readonly string[] }[];
      };
    const chosenDerived = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: `decision/${decisionId}/CH1`,
        targetRef: "task/task-evidence",
        relationType: "derives",
        rationale: "The chosen contract authorizes the task.",
        expectedVersion: 0,
      },
      proposer,
    );
    assert.equal(chosenDerived.outcome, "applied", JSON.stringify(chosenDerived));
    const dispatchContext = () =>
      makeTaskProjectionReader({ rootDir }).withSession((projection) =>
        assembleTaskCausalContext({ projection, taskId: "task-evidence" }),
      );
    assert.ok(!dispatchContext()?.includes("# 本任务授权范围"), "proposed decisions do not authorize dispatch");
    assert.equal(validatedAfterRelate.outcome, "applied");
    assert.equal(validationAfterRelate.rows[0]?.valid, true);
    assert.deepEqual(validationAfterRelate.rows[0]?.errors, []);
    for (const scope of [
      { modules: [42], productLines: [] },
      { modules: [""], productLines: [] },
      { modules: ["daemon", "daemon"], productLines: [] },
      { modules: [], productLines: [""] },
      { modules: [], productLines: ["x", "x"] },
    ]) {
      const invalid = await cell.run(
        {
          kind: "decision-amend",
          decisionId,
          reason: "Reject malformed scope at admission.",
          sets: [`applies_to:${JSON.stringify(scope)}`],
          appends: [],
        },
        proposer,
      );
      assert.equal(invalid.code, "invalid_command", JSON.stringify(invalid));
    }
    const amended = await cell.run(
      {
        kind: "decision-amend",
        decisionId,
        reason: "Correct the proposal wording while preserving its existing relation anchor.",
        title: "Lifecycle surface amended",
        standingPolicy: false,
        fulfillments: [],
        sets: [
          'applies_to:{"modules":["kernel","daemon"],"productLines":["harness-anything"]}',
          'chosen:[{"id":"CH1","text":"Preserve correction history"}]',
          'rejected:[{"id":"RJ1","text":"Rewrite in place","whyNot":"It loses history"}]',
          'claims:[{"id":"C1","text":"The task provides evidence.","loadBearing":false}]',
        ],
        appends: [
          'chosen:{"id":"CH2","text":"Preserve correction history"}',
          'rejected:{"id":"RJ2","text":"Rewrite in place","whyNot":"It loses history"}',
          'claims:{"id":"C2","text":"Amendments remain reconstructable","loadBearing":false}',
        ],
        loadBearing: { claimId: "C1", value: false },
        body: "\n# Lifecycle surface amended\n\nHuman prose is a separate channel.\n",
      },
      proposer,
    );
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    const anchoredChoiceRemoval = await cell.run(
      {
        kind: "decision-amend",
        decisionId,
        reason: "Remove the obsolete choice after checking its references.",
        standingPolicy: false,
        fulfillments: [],
        sets: ['chosen:[{"id":"CH2","text":"Preserve correction history"}]'],
        appends: [],
      },
      proposer,
    );
    assert.deepEqual(
      { outcome: anchoredChoiceRemoval.outcome, code: anchoredChoiceRemoval.code },
      { outcome: "op_rejected", code: "invalid_transition" },
    );
    assert.match(String(anchoredChoiceRemoval.rejectionExplanation), /active Relations/u);
    const bodyAmended = await cell.run(
      {
        kind: "decision-amend",
        decisionId,
        reason: "Clarify the proposal prose without changing its option ids.",
        standingPolicy: false,
        fulfillments: [],
        sets: [],
        appends: [],
        body: "\n# Lifecycle surface amended\n\nA second prose correction preserves the first amendment.\n",
      },
      proposer,
    );
    assert.equal(bodyAmended.outcome, "applied", JSON.stringify(bodyAmended));
    assert.equal((receiptJson(bodyAmended) as { amendments: readonly unknown[] }).amendments.length, 2);
    await cell.settlePendingMaterialization("read amended decision document");
    const body = readFileSync(path.join(rootDir, "harness", `decisions/decision-${decisionId}/decision.md`), "utf8");
    assert.match(body, /title: "Lifecycle surface amended"/u);
    assert.match(body, /"id":"CH2"/u);
    assert.match(body, /amendments: \[/u);
    assert.match(body, /contentPins: \[/u);
    assert.match(body, /A second prose correction preserves the first amendment/u);
    const beforePreviewRevision = makeTaskEventReader({ repoId: "decision-surface", rootDir }).read().revision,
      preview = await cell.run(
        {
          kind: "decision-amend",
          decisionId,
          reason: "Preview a title correction.",
          title: "Preview only",
          standingPolicy: false,
          fulfillments: [],
          sets: [],
          appends: [],
          dryRun: true,
        },
        proposer,
      );
    assert.equal(preview.outcome, "pending");
    assert.equal(preview.acceptance, null);
    assert.equal((receiptJson(preview) as { dryRun: boolean }).dryRun, true);
    assert.equal(makeTaskEventReader({ repoId: "decision-surface", rootDir }).read().revision, beforePreviewRevision);
    assert.equal(
      readFileSync(path.join(rootDir, "harness", "decisions/decision-" + decisionId + "/decision.md"), "utf8"),
      body,
    );
    const validated = await cell.run({ kind: "decision-validate", decisionId }, proposer),
      validation = receiptJson(validated) as {
        rows: readonly { readonly valid: boolean; readonly warnings: readonly string[] }[];
        readonly report: { readonly readOnly: boolean };
      };
    assert.equal(validated.outcome, "applied");
    assert.equal(validation.report.readOnly, true);
    assert.equal(validation.rows[0]?.valid, true);
    assert.deepEqual(validation.rows[0]?.warnings, []);
    const accepted = await cell.run(
      {
        kind: "decision-accept",
        decisionId,
        rationale: "Independent judgment after reviewing the proposal.",
        judgmentOnlyRationale: "Independent judgment after reviewing the proposal.",
      },
      arbiter,
    );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    assert.equal(receiptJson(accepted).state, "in_effect");
    const consentRequiredAmend = await cell.run(
        {
          kind: "decision-amend",
          decisionId,
          reason: "Correct the owner-approved title.",
          title: "Owner-approved title correction",
          standingPolicy: false,
          fulfillments: [],
          sets: ['appliesTo:{"modules":["storage"],"productLines":["harness-anything"]}'],
          appends: [],
        },
        proposer,
      ),
      consentsBeforeAmend = (
        receiptJson(await cell.run({ kind: "decision-show", decisionId }, proposer)).decision as {
          readonly judgmentConsents: readonly unknown[];
        }
      ).judgmentConsents;
    assert.deepEqual(
      { outcome: consentRequiredAmend.outcome, code: consentRequiredAmend.code },
      { outcome: "op_rejected", code: "invalid_command" },
    );
    assert.match(String(consentRequiredAmend.rejectionExplanation), /amendment consent requires/u);
    const consentedAmend = await cell.run(
      {
        kind: "decision-amend",
        decisionId,
        reason: "Correct the owner-approved title.",
        title: "Owner-approved title correction",
        standingPolicy: false,
        fulfillments: [],
        sets: ['appliesTo:{"modules":["storage"],"productLines":["harness-anything"]}'],
        appends: [],
        consentBy: "person-proposer",
        consentAt: "2026-08-15T00:10:00.000Z",
        consentChannel: "chat",
      },
      proposer,
    );
    assert.equal(consentedAmend.outcome, "applied", JSON.stringify(consentedAmend));
    const consentedDecision = receiptJson(await cell.run({ kind: "decision-show", decisionId }, proposer)).decision as {
      readonly judgmentConsents: readonly unknown[];
      readonly amendments: readonly {
        readonly ownerConsent?: {
          readonly consentBy: string;
          readonly consentAt: string;
          readonly consentChannel: string;
        };
      }[];
      readonly title: string;
      readonly appliesTo: { modules: readonly string[]; productLines: readonly string[] };
    };
    assert.deepEqual(consentedDecision.appliesTo, { modules: ["storage"], productLines: ["harness-anything"] });
    await cell.settlePendingMaterialization("read scope-amended document");
    assert.match(
      readFileSync(path.join(rootDir, "harness", `decisions/decision-${decisionId}/decision.md`), "utf8"),
      /applies_to: \{"modules":\["storage"\],"productLines":\["harness-anything"\]\}/u,
    );
    assert.equal(consentedDecision.title, "Owner-approved title correction");
    assert.deepEqual(consentedDecision.judgmentConsents, consentsBeforeAmend);
    assert.deepEqual(consentedDecision.amendments.at(-1)?.ownerConsent, {
      consentBy: "person-proposer",
      consentAt: "2026-08-15T00:10:00.000Z",
      consentChannel: "chat",
      recordedBy: proposer.actor,
    });
    assert.match(
      dispatchContext() ?? "",
      new RegExp(`来源 / Source: decision/${decisionId}/CH1; state=in_effect`, "u"),
    );
    await cell.settlePendingMaterialization("read accepted decision document");
    assert.match(
      readFileSync(path.join(rootDir, "harness", `decisions/decision-${decisionId}/decision.md`), "utf8"),
      /## Judgment-only acceptance\n\nIndependent judgment after reviewing the proposal\./u,
    );
    const replacementIdentity = { ...oldIdentity, type: "relates" as const },
      replacementId = deriveRelationId(replacementIdentity),
      retired = await cell.run(
        {
          kind: "relation-unrelate",
          relationId: oldRelationId,
          reason: "The delivery now records a durable association.",
          expectedVersion: related.revision,
        },
        proposer,
      );
    assert.equal(retired.outcome, "applied", JSON.stringify(retired));
    const replaced = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: replacementIdentity.source,
        targetRef: replacementIdentity.target,
        relationType: replacementIdentity.type,
        rationale: "The delivery now records a durable association.",
        expectedVersion: 0,
      },
      proposer,
    );
    assert.equal(replaced.outcome, "applied", JSON.stringify(replaced));
    assert.equal((receiptJson(replaced) as { relationId: string }).relationId, replacementId);
    const superseded = await cell.run(
      {
        kind: "decision-transition",
        targetState: "superseded",
        decisionId,
      },
      proposer,
    );
    assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
    assert.equal(receiptJson(superseded).state, "superseded");
    assert.ok(!dispatchContext()?.includes("# 本任务授权范围"), "superseding removes the grant on the next read");
    const terminalRetry = await cell.run(
      {
        kind: "decision-transition",
        targetState: "outcome_retired",
        decisionId,
      },
      proposer,
    );
    assert.equal(terminalRetry.code, "invalid_transition");
    assert.equal((await cell.run(proposal("Second batch member"), proposer)).outcome, "applied");
    const repinned = await cell.run(
      { kind: "decision-repin", all: true, migrationEvidence: "task/task-evidence/audit-2026-08-15" },
      proposer,
    );
    assert.equal(repinned.outcome, "applied", JSON.stringify(repinned));
    assert.equal((receiptJson(repinned) as { decisionIds: readonly string[] }).decisionIds.length, 2);
    assert.equal(repinned.status, "accepted_durable");
    assert.equal(repinned.acceptance?.revisionTo - repinned.acceptance?.revisionFrom, 1);
    assert.equal(repinned.acceptance?.memberOpIds.length, 2);
    assert.equal(repinned.acceptance?.memberOpIds.at(-1), repinned.opId);
    const acceptedStore = makeTaskEventReader({ repoId: "decision-surface", rootDir });
    assert.deepEqual(acceptedStore.readCommandOutcome(repinned.opId), {
      opId: repinned.opId,
      intentDigest: acceptedStore.readCommandOutcome(repinned.opId)?.intentDigest,
      summary: "decision_repinned",
      status: "accepted_durable",
      firstRevision: repinned.acceptance?.revisionFrom,
      lastRevision: repinned.acceptance?.revisionTo,
      recordedAt: acceptedStore.readCommandOutcome(repinned.opId)?.recordedAt,
      memberOpIds: repinned.acceptance?.memberOpIds,
      rejectionCode: null,
    });
    await acceptedStore.drain();
    await cell.settlePendingMaterialization("continue after decision repin batch");
    const inputPath = path.join(rootDir, "evidence.md");
    writeFileSync(inputPath, "A stable distilled observation.\nSupporting detail.\n");
    const candidate = await cell.run(
        { kind: "distill-candidate", taskId: "task-evidence", inputPath: "evidence.md" },
        proposer,
      ),
      candidateReport = receiptJson(candidate) as {
        candidatePath: string;
        factState: string;
        factWrite: boolean;
        subject: { kind: string; ref: string; contentSha256: string };
      };
    assert.deepEqual(
      {
        outcome: candidate.outcome,
        status: candidate.status,
        proof: candidate.proof,
        factState: candidateReport.factState,
        factWrite: candidateReport.factWrite,
      },
      { outcome: "applied", status: "settled_no_write", proof: undefined, factState: "candidate", factWrite: false },
    );
    assert.equal(candidateReport.subject.kind, "workspace-file");
    assert.equal(candidateReport.subject.ref, "evidence.md");
    assert.match(candidateReport.subject.contentSha256, /^[0-9a-f]{64}$/u);
    const promoted = await cell.run(
      {
        kind: "distill-promote",
        taskId: "task-evidence",
        candidatePath: candidateReport.candidatePath,
        statement: "A stable distilled observation.",
        factId: "F-DEADBEEF",
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: ["abstract_rule"],
      },
      proposer,
    );
    assert.equal(promoted.outcome, "applied", JSON.stringify(promoted));
    assert.equal((promoted as Record<string, unknown>).factId, "F-DEADBEEF");
    await cell.settlePendingMaterialization("read promoted fact document");
    const factBody = readFileSync(path.join(rootDir, "harness/facts/F-DEADBEEF.md"), "utf8");
    assert.match(factBody, /### F-DEADBEEF/u);
    assert.match(factBody, /provenance=.*workspace-file/u);
    const events = makeTaskEventReader({ repoId: "decision-surface", rootDir }).read().events,
      decisionEvents = events.filter((event) => event.schema === "decision-event/v1"),
      relationEvents = events.filter((event) => event.schema === "relation-event/v1");
    const amendments = decisionEvents.filter((event) => event.type === "decision_amended");
    assert.equal(amendments.length, 3);
    const firstAmendment = decisionEvents.find((event) => event.type === "decision_amended");
    assert.equal(
      firstAmendment?.payload.reason,
      "Correct the proposal wording while preserving its existing relation anchor.",
    );
    assert.deepEqual(firstAmendment?.payload.previous.chosen, [{ id: "CH1", text: "Use immutable events" }]);
    assert.deepEqual(firstAmendment?.payload.next.chosen, [
      { id: "CH1", text: "Preserve correction history" },
      { id: "CH2", text: "Preserve correction history" },
    ]);
    assert.equal(firstAmendment?.payload.amendment.reason, firstAmendment?.payload.reason);
    assert.deepEqual(
      firstAmendment?.payload.amendment.changes.map(({ field }) => field),
      ["title", "appliesTo", "chosen", "rejected", "claims", "body"],
    );
    assert.ok(
      firstAmendment?.payload.amendment.changes.every(({ beforeDigest, afterDigest }) => beforeDigest !== afterDigest),
    );
    assert.equal(amendments.at(-1)?.payload.ownerConsent?.consentBy, "person-proposer");
    assert.deepEqual(
      relationEvents.map((event) => event.type),
      ["relation_created", "relation_created", "relation_retired", "relation_created"],
    );
    assert.equal(decisionEvents.filter((event) => event.type === "decision_repinned").length, 2);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("decision propose rejects its heading-only default body", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-placeholder-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("decision-placeholder"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "decision-placeholder-test",
    now: monotonicClock(),
  });
  try {
    assert.equal(
      (await cell.run({ kind: "task-create", taskId: "task-evidence", title: "Decision evidence" }, proposer)).outcome,
      "applied",
    );
    const proposed = await cell.run(proposal("Placeholder decision", false), proposer);
    assert.equal(proposed.outcome, "op_rejected", JSON.stringify(proposed));
    assert.equal(proposed.code, "body_placeholder");
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("decision accept preserves the proposal fulfillments and dry-run uses admission", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-fulfillments-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("decision-fulfillments"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "decision-fulfillments-test",
    now: monotonicClock(),
  });
  try {
    const proposed = await cell.run(
        {
          kind: "decision-propose",
          jsonInput: JSON.stringify({
            title: "Pre-fulfilled claims",
            question: "Can acceptance repeat the proposal fulfillment declarations?",
            riskTier: "high",
            urgency: "high",
            vertical: "software/coding",
            preset: "architecture-decision",
            decisionClass: "ordinary",
            appliesTo: { modules: ["daemon"], productLines: [] },
            chosen: [{ id: "CH1", text: "Treat matching declarations as idempotent" }],
            rejected: [{ id: "RJ1", text: "Reject every repeat", whyNot: "It rejects the canonical CLI flow" }],
            claims: [
              { id: "C1", text: "The first claim is evidenced.", loadBearing: true },
              { id: "C2", text: "The second claim is evidenced.", loadBearing: true },
            ],
            fulfillments: [
              { claimId: "C1", mode: "evidenced" },
              { claimId: "C2", mode: "evidenced" },
            ],
          }),
          body: "# Pre-fulfilled claims\n\nThe complete proposal body.\n",
        },
        proposer,
      ),
      decisionId = String(receiptJson(proposed).decisionId),
      before = makeTaskEventReader({ repoId: "decision-fulfillments", rootDir }).read().revision,
      adjudication = {
        kind: "decision-accept",
        decisionId,
        rationale: "The arbiter verified both claims and accepts the recorded evidence.",
        judgmentOnlyRationale: "The arbiter verified both claims and accepts the recorded evidence.",
      } as const,
      preview = await cell.run({ ...adjudication, dryRun: true }, arbiter);
    assert.equal(preview.outcome, "pending", JSON.stringify(preview));
    assert.equal(makeTaskEventReader({ repoId: "decision-fulfillments", rootDir }).read().revision, before);
    const accepted = await cell.run(adjudication, arbiter);
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    await cell.settlePendingMaterialization("read accepted decision document");
    assert.match(
      readFileSync(path.join(rootDir, "harness", `decisions/decision-${decisionId}/decision.md`), "utf8"),
      /"fulfillment":"evidenced"/u,
    );
    const correctedClaim = await cell.run(
      {
        kind: "decision-amend",
        decisionId,
        reason: "Correct the fulfilled claim wording and require fresh evidence.",
        standingPolicy: false,
        fulfillments: [],
        sets: [
          'claims:[{"id":"C1","text":"The corrected first claim needs fresh evidence.","loadBearing":true},{"id":"C2","text":"The second claim is evidenced.","loadBearing":true}]',
        ],
        appends: [],
        consentBy: "person-proposer",
        consentAt: "2026-10-31T00:00:00.000Z",
        consentChannel: "cli",
      },
      proposer,
    );
    assert.equal(correctedClaim.outcome, "applied", JSON.stringify(correctedClaim));
    const correctedClaims = (
      receiptJson(await cell.run({ kind: "decision-show", decisionId }, proposer)).decision as {
        readonly claims: readonly { readonly id: string; readonly fulfillment: string | null }[];
      }
    ).claims;
    assert.equal(correctedClaims.find(({ id }) => id === "C1")?.fulfillment, null);
    assert.equal(correctedClaims.find(({ id }) => id === "C2")?.fulfillment, "evidenced");

    const unevidenced = await cell.run(
        { ...proposal("Unevidenced preview"), body: "# Unevidenced preview\n\nComplete prose without evidence.\n" },
        proposer,
      ),
      unevidencedId = String(receiptJson(unevidenced).decisionId),
      rejectedPreview = await cell.run(
        {
          kind: "decision-accept",
          decisionId: unevidencedId,
          rationale: "The arbiter accepts without evidence.",
          dryRun: true,
        },
        arbiter,
      );
    assert.equal(rejectedPreview.outcome, "op_rejected", JSON.stringify(rejectedPreview));
    assert.equal(rejectedPreview.code, "invalid_transition");

    const longChosen = [
      { id: "CH1", text: `Edge propose and amend share one structured wire contract — ${"x".repeat(260)}` },
      { id: "CH2", text: `Unmaterialized baseline resolution unblocks remote-edge doc sync — ${"y".repeat(260)}` },
      { id: "CH3", text: `Offline retro tools read live replica generation and fail closed — ${"z".repeat(240)}` },
    ];
    writeFileSync(
      path.join(rootDir, "long-propose.json"),
      JSON.stringify({
        title: "Long chosen parity",
        question: "Does edge decision-amend produce the same chosen snapshot as decision-propose?",
        riskTier: "medium",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: longChosen,
        rejected: [{ id: "RJ1", text: "Truncate at 512 chars", whyNot: "Rejects multi-clause amendments." }],
        claims: [],
        fulfillments: [],
      }),
    );
    const proposeParsed = parseThinCommand(
      [
        "decision",
        "propose",
        "--from-file",
        "long-propose.json",
        "--body",
        "# Long chosen parity\n\n## 背景\n\nKnown facts.\n\n## 权衡\n\nCompared options.\n\n## 结论\n\nAdopt it.\n",
      ],
      rootDir,
    );
    assert.equal(proposeParsed.ok, true);
    if (proposeParsed.ok) {
      const proposeWire = serializeFleetAction(proposeParsed.command);
      const proposeFrame = parseFleetFrame(
        JSON.stringify({
          schema: "fleet.task.command/v1",
          messageId: "msg-propose-long",
          writerEpoch: 1,
          opId: "op-propose-long",
          repoId: "decision-fulfillments",
          taskId: null,
          action: proposeWire,
          docChanges: null,
          mirrorBaseCut: null,
        }),
      ) as { readonly action: Record<string, unknown> };
      const proposedLong = await cell.run(proposeFrame.action as never, proposer);
      assert.equal(proposedLong.outcome, "applied", JSON.stringify(proposedLong));
      const proposedLongId = String(receiptJson(proposedLong).decisionId);

      const amendParsed = parseThinCommand(
        [
          "decision",
          "amend",
          unevidencedId,
          "--reason",
          "Match long chosen snapshot over Fleet",
          "--set",
          `chosen:${JSON.stringify(longChosen)}`,
        ],
        rootDir,
      );
      assert.equal(amendParsed.ok, true);
      if (amendParsed.ok) {
        const amendWire = serializeFleetAction(amendParsed.command);
        const amendFrame = parseFleetFrame(
          JSON.stringify({
            schema: "fleet.task.command/v1",
            messageId: "msg-amend-long",
            writerEpoch: 1,
            opId: "op-amend-long",
            repoId: "decision-fulfillments",
            taskId: null,
            action: amendWire,
            docChanges: null,
            mirrorBaseCut: null,
          }),
        ) as { readonly action: Record<string, unknown> };
        const amendedLong = await cell.run(amendFrame.action as never, proposer);
        assert.equal(amendedLong.outcome, "applied", JSON.stringify(amendedLong));
        const fromPropose = (
          receiptJson(await cell.run({ kind: "decision-show", decisionId: proposedLongId }, proposer)).decision as {
            readonly chosen: unknown;
          }
        ).chosen;
        const fromAmend = (
          receiptJson(await cell.run({ kind: "decision-show", decisionId: unevidencedId }, proposer)).decision as {
            readonly chosen: unknown;
          }
        ).chosen;
        assert.deepEqual(fromAmend, fromPropose);
      }
    }
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("Evidence relations reject non-claim sources before writing and identify the missing accept edge", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-evidence-anchor-"));
  initRepo(rootDir);
  const repoId = workspaceId("decision-evidence-anchor"),
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "evidence-anchor-test" });
  try {
    const proposed = await cell.run(
      {
        ...proposal("Evidence anchor admission"),
        body: "# Evidence admission\n\nMeasured observations justify the selected approach.",
      },
      proposer,
    );
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = receiptJson(proposed).decisionId as string;
    const fact = await cell.run(
      {
        kind: "fact-record",
        factId: "F-12345678",
        statement: "Observed evidence",
        evidenceSource: "test:evidence-anchor",
        confidence: "high",
        memoryClass: "semantic",
      },
      proposer,
    );
    assert.equal(fact.outcome, "applied", JSON.stringify(fact));
    const before = makeTaskEventReader({ repoId, rootDir }).readHead()?.revision;
    for (const anchor of ["CH1", "RJ1", ""]) {
      const related = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: `decision/${decisionId}${anchor ? `/${anchor}` : ""}`,
          targetRef: "fact/F-12345678",
          relationType: "evidenced-by",
          rationale: "Evidence must originate at a declared claim.",
          expectedVersion: 0,
        },
        proposer,
      );
      assert.equal(related.outcome, "op_rejected", JSON.stringify(related));
      assert.equal(related.code, "relation_source_anchor_invalid", JSON.stringify(related));
      assert.match(JSON.stringify(related), /C1/);
      assert.equal(makeTaskEventReader({ repoId, rootDir }).readHead()?.revision, before);
    }
    const accepted = await cell.run(
      { kind: "decision-accept", decisionId, rationale: "Attempt without evidence", judgmentOnlyRationale: null },
      arbiter,
    );
    assert.equal(accepted.code, "invalid_transition", JSON.stringify(accepted));
    assert.match(JSON.stringify(accepted), /evidenced-by/);
    assert.match(JSON.stringify(accepted), new RegExp(`decision/${decisionId}/C1`));
    const related = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: `decision/${decisionId}/C1`,
        targetRef: "fact/F-12345678",
        relationType: "evidenced-by",
        rationale: "Measured claim evidence.",
        expectedVersion: 0,
      },
      proposer,
    );
    assert.equal(related.outcome, "applied", JSON.stringify(related));
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("the decisions readiness cache key never reserializes the decision rows", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-readiness-cache-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("decision-readiness-cache"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "decision-readiness-cache-test",
    now: monotonicClock(),
  });
  try {
    assert.equal((await cell.run(proposal("Readiness cache"), proposer)).outcome, "applied");
    const first = await cell.read("repo.decisions.list");
    assert.equal(first.decisions.length, 1);
    assert.ok(first.decisions[0]?.readiness, "the full projection carries the git readiness rows");

    // A repeated identical read must hit the readiness cache without rebuilding the key from every
    // decision row: a long-lived daemon serves this read per GUI poll, so the key has to be O(1).
    const reserialized: number[] = [],
      stringify = JSON.stringify;
    JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
      if (
        Array.isArray(value) &&
        value.length === 1 &&
        typeof (value[0] as { readonly decisionId?: unknown } | undefined)?.decisionId === "string"
      )
        reserialized.push(value.length);
      return stringify(value, ...(rest as Parameters<typeof stringify>));
    }) as typeof JSON.stringify;
    let cached: typeof first;
    try {
      cached = await cell.read("repo.decisions.list");
    } finally {
      JSON.stringify = stringify;
    }
    assert.deepEqual(reserialized, []);
    assert.deepEqual(
      cached.decisions.map(({ decisionId }) => decisionId),
      first.decisions.map(({ decisionId }) => decisionId),
    );

    // A later write bumps the ledger revision, and the cache key must follow it: the next read sees
    // the new decision's readiness instead of the rows cached before the write.
    assert.equal((await cell.run(proposal("Readiness cache second"), proposer)).outcome, "applied");
    const updated = await cell.read("repo.decisions.list");
    assert.equal(updated.decisions.length, 2);
    assert.ok(updated.decisions.every(({ readiness }) => readiness));
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("Decision validation preserves Proxy query methods and reads dematerialized history", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-decision-validation-proxy-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("decision-validation-proxy"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "decision-validation-proxy-test",
    now: monotonicClock(),
  });
  const reader = makeTaskProjectionReader({ rootDir });
  try {
    const proposed = await cell.run(proposal("Proxy validation"), proposer),
      decisionId = receiptJson(proposed).decisionId as string;
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    for (const terminal of [false, true]) {
      if (terminal) {
        const rejected = await cell.run(
          { kind: "decision-reject", decisionId, reason: "Retain the rejected package in object history." },
          withPolicyGroup(
            { ...proposer, actor: { principal: proposer.actor.principal, executor: null } },
            "maintainer",
          ),
        );
        assert.equal(rejected.outcome, "applied", JSON.stringify(rejected));
      }
      reader.withSession((queries) => {
        const decision = queries.readDecision(decisionId).decision,
          readHistory = queries.readDocumentHistory;
        assert.ok(decision);
        assert.ok(readHistory);
        assert.equal(queries.readDocument(decision.path).document === null, terminal);
        if (terminal) assert.ok(readHistory(decision.path).document);
        for (const missingHistory of terminal ? [false, true] : [false]) {
          // PG readers expose methods through get, without enumerable own properties.
          const projection = new Proxy({} as TaskProjection, {
            get: (_, key) => {
              if (key === "readDocumentHistory")
                return (logicalPath: string) => {
                  assert.equal(terminal, true, "active documents must take precedence over history");
                  const history = readHistory(logicalPath);
                  return missingHistory ? { ...history, document: null } : history;
                };
              return Reflect.get(queries, key);
            },
          });
          assert.deepEqual(Object.keys(projection), []);
          const executor = makeEntityActionCatalogExecutor({
            projection,
            store: {} as never,
            now: monotonicClock(),
            sessionIdentity: () => assert.fail("validation must not invoke writer identity"),
            readSettings: () => repositorySettings(INITIAL_SETTINGS_V1),
          });
          for (const selection of [{ decisionId }, { all: true }]) {
            const receipt = executor.run({ kind: "decision-validate", ...selection }, proposer, "proxy-validation");
            assert.ok(!(receipt instanceof Promise), "validation remains a synchronous projection read");
            assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
            const rows = receiptJson(receipt).rows as readonly { valid: boolean; errors: readonly string[] }[];
            assert.equal(rows.length, 1);
            assert.equal(rows[0]?.valid, !missingHistory);
            if (missingHistory) assert.ok(rows[0]?.errors.includes("decision package document is missing"));
            else assert.deepEqual(rows[0]?.errors, []);
          }
        }
      });
    }
  } finally {
    reader.close();
    await cell.close();
    removeTempRepository(rootDir);
  }
});

function proposal(title: string, withBody = true) {
  return {
    kind: "decision-propose",
    ...(withBody
      ? { body: "# Decision\n\n## 背景\n\nKnown facts.\n\n## 权衡\n\nCompared options.\n\n## 结论\n\nAdopt it.\n" }
      : {}),
    jsonInput: JSON.stringify({
      title,
      question: "Should the full Decision lifecycle use immutable events?",
      riskTier: "medium",
      urgency: "high",
      vertical: "software/coding",
      preset: "standard-task",
      decisionClass: "ordinary",
      appliesTo: { modules: ["daemon"], productLines: [] },
      chosen: [{ id: "CH1", text: "Use immutable events" }],
      rejected: [{ id: "RJ1", text: "Rewrite files", whyNot: "It loses event history" }],
      claims: [{ id: "C1", text: "The task provides evidence.", loadBearing: true }],
      fulfillments: [],
    }),
  } as const;
}
function receiptJson(receipt: { readonly evidence?: string }): Record<string, unknown> {
  return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
}
function monotonicClock(): () => string {
  let second = 0;
  return () => new Date(Date.UTC(2026, 7, 15, 0, 0, 0) + second++ * 1000).toISOString();
}
function initRepo(rootDir: string): void {
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Decision Surface Test");
  git(rootDir, "config", "user.email", "decision-surface@example.invalid");
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "layout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  git(rootDir, "add", ".");
  git(rootDir, "commit", "-qm", "base");
}
function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}
