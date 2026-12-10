// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { attachReceiptAcceptance, waitForReceiptAcceptance } from "../../src/composition/receipt-acceptance.ts";
import { validateWriteReceipt } from "../../src/domain/receipt-domain-registry.ts";
import {
  receiptAcceptanceStorages,
  unsatisfiedReceiptPredicates,
  validateReceiptAcceptance,
  type ReceiptAcceptanceFields,
} from "../../src/domain/receipt-acceptance.ts";

const cut = { repoId: "repo", generation: 1, revision: 2, headDigest: `sha256:${"a".repeat(64)}` } as const;
const pending = { state: "pending", cut: null } as const;
const accepted: ReceiptAcceptanceFields = {
  status: "accepted_durable",
  acceptance: {
    storage: "sqlite",
    durability: "local_fsync",
    recordedAt: "2026-09-06T00:00:00Z",
    revisionFrom: 1,
    revisionTo: 2,
    memberOpIds: ["member", "command"],
    cut,
  },
  projection: { state: "verified", cut },
  git: { ...pending, commitSha: null },
  worktree: pending,
  replica: { state: "not_configured", cut: null },
};

test("public receipt requires explicit acceptance fields", () => {
  assert.match(validateWriteReceipt({ outcome: "applied", opId: "command" }).join("\n"), /receipt status is invalid/u);
});
test("task-start risk advice is an optional but closed structured receipt field", () => {
  const receipt = {
    outcome: "applied",
    opId: "start-command",
    status: "settled_no_write",
    acceptance: null,
    projection: pending,
    git: { ...pending, commitSha: null },
    worktree: pending,
    replica: { state: "not_configured", cut: null },
    visibility: "center",
    evidence: "start-command",
    authorizationDecision: {
      policyRef: "policy@1",
      actor: { principal: { personId: "worker" }, executor: null },
      subject: "task/task-start",
      bindingsUsed: [],
      outcome: "allowed",
      reasonCodes: ["allowed"],
      nextActions: [],
      evaluatedAtCut: "canonical:1",
    },
    riskTierAdvice: {
      schema: "task-risk-tier-advice/v1",
      declaredTier: "low",
      suggestedTier: "low",
      profileId: "lightweight",
      reasons: ["declared low risk", "submit rechecks the delivery"],
    },
  } as const;
  assert.deepEqual(validateWriteReceipt(receipt), []);
  assert.match(
    validateWriteReceipt({ ...receipt, riskTierAdvice: { ...receipt.riskTierAdvice, unstructured: true } }).join("\n"),
    /riskTierAdvice must be a task-risk-tier-advice\/v1 object/u,
  );
  assert.match(
    validateWriteReceipt({
      ...receipt,
      riskTierAdvice: { ...receipt.riskTierAdvice, declaredTier: "high", suggestedTier: "low" },
    }).join("\n"),
    /riskTierAdvice must be a task-risk-tier-advice\/v1 object/u,
  );
});
test("submit risk assessment receipt shape preserves historical tier pairs", () => {
  const receipt = {
    outcome: "applied",
    opId: "submit-command",
    status: "settled_no_write",
    acceptance: null,
    projection: pending,
    git: { ...pending, commitSha: null },
    worktree: pending,
    replica: { state: "not_configured", cut: null },
    visibility: "center",
    evidence: "submit-command",
    authorizationDecision: {
      policyRef: "policy@1",
      actor: { principal: { personId: "worker" }, executor: null },
      subject: "task/task-submit",
      bindingsUsed: [],
      outcome: "allowed",
      reasonCodes: ["allowed"],
      nextActions: [],
      evaluatedAtCut: "canonical:1",
    },
    riskTierAssessment: {
      schema: "task-risk-tier-assessment/v1",
      declaredTier: "low",
      effectiveTier: "high",
      deliveryBaseSha: "a".repeat(40),
      deliveryHeadSha: "b".repeat(40),
      matchedPathReviewers: [],
      reasons: ["repository-risk-floor: sensitive repository surface: packages/app/src/auth.ts"],
    },
  } as const;
  assert.deepEqual(validateWriteReceipt(receipt), []);
  assert.deepEqual(
    validateWriteReceipt({
      ...receipt,
      riskTierAssessment: { ...receipt.riskTierAssessment, declaredTier: "high", effectiveTier: "low" },
    }),
    [],
    "receipt validation checks assessment shape without narrowing its v1 tier pairs",
  );
});
test("D4 accepts a committed interval while Git and worktree remain pending", () => {
  for (const storage of receiptAcceptanceStorages) {
    const receipt = {
      ...accepted,
      acceptance: { ...accepted.acceptance!, storage },
      opId: "command",
      outcome: "applied",
    };
    assert.deepEqual(validateReceiptAcceptance(receipt), []);
  }
  for (const invalidStorage of ["wal", "pglite", "", 123]) {
    assert.match(
      validateReceiptAcceptance({
        ...accepted,
        acceptance: { ...accepted.acceptance!, storage: invalidStorage },
        opId: "command",
        outcome: "applied",
      }).join("\n"),
      /committed acceptance interval/u,
    );
  }
  assert.deepEqual(unsatisfiedReceiptPredicates(accepted, ["accepted_durable", "projection_visible", "git_verified"]), [
    "git_verified",
  ]);
});
for (const generation of [1, 2, 3]) {
  test("D4 preserves the accepting store generation across every receipt cut", () => {
    const acceptedGenerationCut = { ...cut, generation } as const,
      receipt = attachReceiptAcceptance(
        { outcome: "no_changes", opId: "command", evidence: "same-result:command" },
        {
          readCommandOutcome: () => ({
            status: "accepted_durable",
            firstRevision: 1,
            lastRevision: 2,
            memberOpIds: ["member", "command"],
            recordedAt: "2026-09-06T00:00:00Z",
          }),
          readEvent: () => ({ opId: "command" }),
          publication: () => ({ cut }),
          ledgerMetadata: () => ({ repoId: "repo", generation, revision: 2, storage: "sqlite" }),
          followerStatus: () => ({
            git: { status: "verified", cut, commitSha: "a".repeat(40) },
            worktree: { status: "verified", cut, commitSha: "a".repeat(40) },
          }),
        } as never,
        { readCut: () => ({ watermark: 2 }) } as never,
      );
    assert.equal(receipt.acceptance?.storage, "sqlite");
    assert.deepEqual(receipt.acceptance?.cut, acceptedGenerationCut);
    assert.deepEqual(receipt.projection.cut, acceptedGenerationCut);
    assert.deepEqual(receipt.git.cut, acceptedGenerationCut);
    assert.deepEqual(receipt.worktree.cut, acceptedGenerationCut);
    assert.deepEqual(validateReceiptAcceptance(receipt), []);
  });
}

test("attachReceiptAcceptance reflects PostgreSQL and SQLite store backends and fails closed when storage is missing", () => {
  const baseStore = {
    readCommandOutcome: () => ({
      opId: "command",
      status: "accepted_durable",
      firstRevision: 1,
      lastRevision: 2,
      memberOpIds: ["member", "command"],
      recordedAt: "2026-09-06T00:00:00Z",
    }),
    readEvent: () => ({ opId: "command" }),
    publication: () => ({ cut }),
    followerStatus: () => ({
      git: { status: "pending", cut: null, commitSha: null },
      worktree: { status: "pending", cut: null, commitSha: null },
    }),
  };
  const projection = { readCut: () => ({ watermark: 2 }) } as never;

  for (const [label, storePatch, expectedStorage] of [
    [
      "metadata sqlite",
      { ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2, storage: "sqlite" }) },
      "sqlite",
    ],
    [
      "metadata postgres",
      { ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2, storage: "postgres" }) },
      "postgres",
    ],
    [
      "canonicalRef postgres",
      { canonicalRef: "postgres:canonical", ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2 }) },
      "postgres",
    ],
    [
      "canonicalRef pglite",
      { canonicalRef: "pglite:canonical", ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2 }) },
      "postgres",
    ],
    [
      "canonicalRef sqlite",
      { canonicalRef: "sqlite:generation-3", ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2 }) },
      "sqlite",
    ],
  ] as const) {
    const receipt = attachReceiptAcceptance(
      { outcome: "applied", opId: "command" },
      { ...baseStore, ...storePatch } as never,
      projection,
    );
    assert.equal(receipt.acceptance?.storage, expectedStorage, label);
    assert.equal(receipt.evidence, `${expectedStorage}-command:command`, label);
    assert.deepEqual(validateReceiptAcceptance(receipt), [], label);
  }

  for (const badPatch of [
    { ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2 }) },
    { ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2, storage: "wal" }) },
  ]) {
    assert.throws(
      () =>
        attachReceiptAcceptance(
          { outcome: "applied", opId: "command" },
          { ...baseStore, ...badPatch } as never,
          projection,
        ),
      /store storage backend is (?:missing or )?invalid/u,
    );
  }
});

test("D4 refuses applied before commit, invented intervals, and Git SHA without verified cut", () => {
  assert.match(
    validateReceiptAcceptance({ ...accepted, status: "unknown", acceptance: null, outcome: "applied" }).join("\n"),
    /applied requires/u,
  );
  assert.match(
    validateReceiptAcceptance({
      ...accepted,
      opId: "command",
      acceptance: { ...accepted.acceptance!, revisionFrom: 2 },
    }).join("\n"),
    /committed acceptance interval/u,
  );
  assert.match(
    validateReceiptAcceptance({ ...accepted, opId: "command", git: { ...pending, commitSha: "a".repeat(40) } }).join(
      "\n",
    ),
    /git must report/u,
  );
});
test("wait predicates require the same repository, generation and cut ancestry", () => {
  for (const wrong of [
    { ...cut, repoId: "other" },
    { ...cut, generation: 2 },
    { ...cut, revision: 1 },
    { ...cut, headDigest: `sha256:${"b".repeat(64)}` },
  ])
    assert.deepEqual(
      unsatisfiedReceiptPredicates({ ...accepted, git: { state: "verified", cut: wrong, commitSha: "a".repeat(40) } }, [
        "git_verified",
      ]),
      ["git_verified"],
    );
  assert.deepEqual(
    unsatisfiedReceiptPredicates({ ...accepted, git: { state: "verified", cut, commitSha: "a".repeat(40) } }, [
      "git_verified",
      "worktree_visible",
    ]),
    ["worktree_visible"],
  );
});
test("wait timeout preserves durable acceptance and lists unsatisfied facets", () => {
  assert.deepEqual(
    validateReceiptAcceptance({
      ...accepted,
      opId: "command",
      wait: { state: "timed_out", unsatisfied: ["git_verified"] },
    }),
    [],
  );
  assert.match(
    validateReceiptAcceptance({
      ...accepted,
      opId: "command",
      wait: { state: "satisfied", unsatisfied: ["git_verified"] },
    }).join("\n"),
    /wait result/u,
  );
});

test("wait returns when the follower settles instead of polling out the deadline", async () => {
  let reads = 0,
    settlements = 0;
  const receipt = await waitForReceiptAcceptance(
      () => {
        reads++;
        return { outcome: "applied", opId: "command", ...accepted };
      },
      ["git_verified"],
      5000,
      undefined,
      async () => {
        settlements++;
      },
    ),
    wait = (receipt as { wait?: { state: string; unsatisfied: readonly string[] } }).wait;
  assert.equal(wait?.state, "timed_out");
  assert.deepEqual(wait?.unsatisfied, ["git_verified"]);
  assert.equal(settlements, 1, "settle the follower once rather than polling it");
  assert.equal(reads, 2, "read the receipt before and after that settlement");
});

test("fleet receipts cannot wait for a Git publication", async () => {
  const { git: _git, ...fleet } = accepted;
  await assert.rejects(
    waitForReceiptAcceptance(() => ({ outcome: "applied", opId: "command", ...fleet }), ["git_verified"], 0),
    { code: "unsupported_wait_condition" },
  );
});

test("wait honors the deadline when the follower settlement never resolves", async () => {
  const startedAt = performance.now(),
    receipt = await waitForReceiptAcceptance(
      () => ({ outcome: "applied", opId: "command", ...accepted }),
      ["git_verified"],
      50,
      undefined,
      () => new Promise(() => {}),
    ),
    wait = (receipt as { wait?: { state: string; unsatisfied: readonly string[] } }).wait;
  assert.equal(wait?.state, "timed_out");
  assert.ok(performance.now() - startedAt >= 40);
});

test("an intent-conflict rejection cannot borrow acceptance from the operation id's older command", () => {
  const receipt = attachReceiptAcceptance(
    {
      outcome: "op_rejected",
      opId: "command",
      code: "op_conflict",
      origin: "daemon",
      worktreeVisible: true,
      canonicalVisible: true,
      proof: { committedRevision: 2, appliedCut: 2, durable: true, canonicalVisible: true, worktreeVisible: true },
    },
    {
      readCommandOutcome: () => ({
        status: "accepted_durable",
        firstRevision: 1,
        lastRevision: 2,
        memberOpIds: ["member", "command"],
      }),
      readEvent: () => {
        throw new Error("rejected invocation must not certify old accepted members");
      },
    } as never,
    {} as never,
  );
  assert.equal(receipt.outcome, "op_rejected");
  assert.equal(receipt.status, "rejected");
  assert.equal(receipt.acceptance, null);
  assert.equal(receipt.worktreeVisible, false);
  assert.equal(receipt.canonicalVisible, false);
  assert.equal(receipt.proof, undefined);
  assert.deepEqual(validateReceiptAcceptance(receipt), []);
});

test("an idempotent no-change result retains its accepted interval without claiming another application", () => {
  const store = {
    readCommandOutcome: () => ({
      status: "accepted_durable",
      firstRevision: 1,
      lastRevision: 2,
      memberOpIds: ["member", "command"],
      recordedAt: "2026-09-06T00:00:00Z",
    }),
    readEvent: () => ({ opId: "command" }),
    publication: () => ({ cut }),
    ledgerMetadata: () => ({ repoId: "repo", generation: 1, revision: 2, storage: "sqlite" }),
    followerStatus: () => ({
      git: { status: "pending", cut: null, commitSha: null },
      worktree: { status: "pending", cut: null, commitSha: null },
    }),
  } as never;
  for (const watermark of [1, 2]) {
    const receipt = attachReceiptAcceptance(
      { outcome: "no_changes", opId: "command", evidence: "same-result:command" },
      store,
      { readCut: () => ({ watermark }) } as never,
    );
    assert.equal(receipt.outcome, "no_changes");
    assert.equal(receipt.status, "accepted_durable");
    assert.equal(receipt.acceptance?.revisionTo, 2);
    assert.equal(receipt.projection.state, watermark === 2 ? "verified" : "pending");
    assert.equal(receipt.git.state, "pending");
    assert.deepEqual(validateReceiptAcceptance(receipt), []);
  }
});

test("a draft that wrote nothing settles as settled_no_write instead of unknown, rejected, or acceptance_unknown", () => {
  const store = { readCommandOutcome: () => null } as never,
    projection = { readCut: () => ({ watermark: 2 }) } as never,
    // The runtime archive draft for a dispatch whose documents are all already published.
    receipt = attachReceiptAcceptance(
      {
        outcome: "no_changes",
        opId: "runtime-archive-already",
        revision: 2,
        code: "already_published",
        origin: "doc-sync",
        evidence: "runtime archive: every document is already published",
        visibility: "center",
      },
      store,
      projection,
    );
  assert.equal(receipt.outcome, "no_changes");
  assert.equal(receipt.code, "already_published");
  assert.equal(receipt.status, "settled_no_write");
  assert.equal(receipt.acceptance, null);
  // The observed ledger revision stays the caller's anchor for a no-op.
  assert.equal(receipt.revision, 2);
  assert.deepEqual(validateReceiptAcceptance(receipt), []);
  const rejected = attachReceiptAcceptance(
    { outcome: "no_changes", opId: "rejected-before" },
    { readCommandOutcome: () => ({ status: "rejected" }) } as never,
    projection,
  );
  assert.equal(rejected.status, "rejected");
  // An applied draft with no committed outcome is still an unestablished acceptance.
  const unverified = attachReceiptAcceptance({ outcome: "applied", opId: "never-recorded" }, store, projection);
  assert.equal(unverified.status, "unknown");
  assert.equal(unverified.code, "acceptance_unknown");
  // The vocabulary binds the new word to a determinate no-write outcome only.
  assert.match(
    validateReceiptAcceptance({ ...receipt, status: "unknown" }).join("\n"),
    /no_changes requires accepted_durable, rejected, or settled_no_write/u,
  );
  assert.match(
    validateReceiptAcceptance({ ...receipt, outcome: "pending" }).join("\n"),
    /settled_no_write requires no_changes or applied/u,
  );
  // A local action that finished without writing the ledger is an applied no-write: no interval, no proof.
  const appliedNoWrite = { ...receipt, outcome: "applied" };
  assert.deepEqual(validateReceiptAcceptance(appliedNoWrite), []);
  assert.match(
    validateReceiptAcceptance({ ...appliedNoWrite, acceptance: accepted.acceptance, opId: "command" }).join("\n"),
    /unaccepted receipt requires acceptance:null/u,
  );
  assert.match(
    validateWriteReceipt({
      ...appliedNoWrite,
      proof: { committedRevision: 2, appliedCut: 2, durable: true, canonicalVisible: true, worktreeVisible: true },
    }).join("\n"),
    /unaccepted receipt must not carry committed proof/u,
  );
});

test("a query-only store resolves applied receipts from events in its accepted stream", () => {
  const event = { opId: "accepted-without-outcome-index", workspaceRevision: 2, occurredAt: "2026-09-06T00:00:00Z" },
    receipt = attachReceiptAcceptance(
      {
        outcome: "applied",
        opId: event.opId,
        proof: {
          committedRevision: event.workspaceRevision,
          appliedCut: 0,
          durable: true,
          canonicalVisible: false,
          worktreeVisible: false,
        },
      },
      {
        readCommandOutcome: () => ({
          opId: event.opId,
          status: "accepted_durable",
          firstRevision: null,
          lastRevision: event.workspaceRevision,
          recordedAt: event.occurredAt,
          memberOpIds: [event.opId],
        }),
        readEventAtRevision: () => event,
        publication: () => ({ cut }),
        ledgerMetadata: () => ({ repoId: "repo", generation: 3, revision: 2, storage: "sqlite" }),
        followerStatus: () => ({ worktree: { status: "pending", cut: null, commitSha: null } }),
      } as never,
      { readCut: () => ({ watermark: 2 }) } as never,
    );

  assert.equal(receipt.status, "accepted_durable");
  assert.equal(receipt.outcome, "applied");
  assert.equal(receipt.code, undefined);
  assert.equal(receipt.acceptance?.revisionFrom, 2);
  assert.equal(receipt.acceptance?.revisionTo, 2);
  assert.deepEqual(receipt.acceptance?.memberOpIds, [event.opId]);
});

test("a writer that already settled its own no-write keeps that verdict instead of becoming unknown", () => {
  // runtime-steer publishes to the dispatch stream, never to the ledger, and says so on its own
  // receipt. Re-judging it against an absent command outcome used to rewrite applied to
  // indeterminate while leaving ok:true, which the GUI receipt exit then rejected as "ok must be
  // false" — after the prompt had already reached the dispatch stream.
  const store = { readCommandOutcome: () => null } as never,
    projection = { readCut: () => ({ watermark: 2 }) } as never,
    settled = attachReceiptAcceptance(
      { outcome: "applied", opId: "runtime-steer-abc", status: "settled_no_write", evidence: "dispatch-stream:abc" },
      store,
      projection,
    );
  assert.equal(settled.status, "settled_no_write");
  assert.equal(settled.outcome, "applied");
  assert.equal(settled.code, undefined, "a determinate no-write must not masquerade as acceptance_unknown");
  assert.equal(settled.origin, undefined);
  assert.deepEqual(validateReceiptAcceptance(settled), []);
  assert.deepEqual(
    validateReceiptAcceptance({
      ...settled,
      acceptance: null,
      projection: { state: "pending", cut: null },
      git: { state: "pending", cut: null, commitSha: null },
      worktree: { state: "pending", cut: null },
      replica: { state: "not_configured", cut: null },
    }),
    [],
  );
  // The claim only covers an applied draft: settled_no_write is not defined for pending work, so a
  // pending receipt that asserts it keeps the ordinary "not finished yet" reading instead of the
  // claim, and never borrows a status the vocabulary does not allow on its outcome.
  const pendingClaim = attachReceiptAcceptance(
    { outcome: "pending", opId: "runtime-steer-pending", status: "settled_no_write" },
    store,
    projection,
  );
  assert.equal(pendingClaim.status, "unknown");
  assert.equal(pendingClaim.outcome, "pending");
});

test("expectedVersion states the projection revision an optimistic-concurrency command resends", () => {
  const receipt = { outcome: "no_changes", opId: "command", evidence: "same-result:command" } as const;
  assert.doesNotMatch(validateWriteReceipt({ ...receipt, expectedVersion: 161594 }).join("\n"), /expectedVersion/u);
  for (const invalid of [-1, 1.5, "161594"]) {
    assert.match(
      validateWriteReceipt({ ...receipt, expectedVersion: invalid }).join("\n"),
      /expectedVersion must be a non-negative integer/u,
      String(invalid),
    );
  }
});
