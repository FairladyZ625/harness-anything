// harness-test-tier: integration
import { waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { makeTaskEventReader } from "@harness-anything/storage";
import { readSettingsFacet, writeRepositorySettingsFacet, type DaemonRepoMode } from "@harness-anything/kernel";
import { realizeTaskPlanFixture, realizedDecisionBody } from "../../../tools/fixtures/task-plan.mjs";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  canonicalRoot,
  commandDescriptorForAction,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  builtinLedgerBackupScheduleId,
  builtinNightlyReckoningScheduleId,
  scheduledLedgerBackupRoot,
  seedBuiltinSchedules,
} from "../src/daemon-host/schedule-builtin-executor.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { cloneGoldenFleetGitRepo, fleetNodeOwners } from "./fleet-store.fixture.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";
import {
  commitDelivery,
  initRepo as initReviewIndependenceRepo,
  submissionOutcome,
  writeCloseout,
  writeSettingsFixture,
} from "./review-independence.fixtures.ts";
import { signInAt, signOutAt } from "./keycloak.fixtures.ts";
import { withPolicyGroup, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { definition, initHarnessRepo } from "./schedule-actions.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const operator = withPolicyGroup(
  { actor: { principal: { personId: "center-operator" }, executor: null }, source: "local" as const },
  "admin",
);

type Receipt = {
  readonly outcome: string;
  readonly code?: string;
  readonly revision?: number;
  readonly rejectionExplanation?: string | null;
  readonly packagePath?: string;
};

const schedule = (scheduleId: string) => ({
  kind: "schedule-create",
  scheduleId,
  name: scheduleId,
  mode: "detect",
  everyMs: 300_000,
  agentId: "probe-agent",
  mission: "Inspect the repository and report success.",
  idempotencyKey: `seed-${scheduleId}`,
});

const edgeNode = (_repoId: string, nodeId: string) => ({ nodeId });

async function openModes(prefix: string) {
  const parent = mkdtempSync(path.join(tmpdir(), prefix)),
    userRoot = path.join(parent, "user");
  for (const [repoId, mode] of [
    ["center", "remote-center"],
    ["edge", "remote-edge"],
  ] as const) {
    rosterRepo(path.join(parent, repoId), repoId);
    registerDaemonRepo({
      canonicalRoot: path.join(parent, repoId),
      repoId,
      mode,
      userRoot,
      createConvenienceLinks: false,
    });
  }
  signInPolicyTestUser(userRoot, "writer", ["center", "edge"], "admin");
  const host = await openDaemonHost({
    daemonId: "center-entrance",
    userRoot,
    storage: { center: { nodeTaskMaterializationPolicy: "include_done" } },
  });
  await host.attachmentsSettled();
  return { parent, host };
}

test("an authenticated center-local principal writes a remote-center ledger", async () => {
  const { parent, host } = await openModes("ha-center-entrance-");
  try {
    const run = (action: Readonly<Record<string, unknown>>) =>
      host.run("center", action as never, auth) as Promise<Receipt>;
    const created = await run({ kind: "task-create", taskId: "task-center-local", title: "Center local" });
    assert.equal(created.outcome, "applied", JSON.stringify(created));

    const scheduled = await run(schedule("center-probe"));
    assert.equal(scheduled.outcome, "applied", JSON.stringify(scheduled));

    await realizeTaskPlanFixture(path.join(parent, "center"), String(created.packagePath), (planPath: string) =>
      run({ kind: "doc-submit", paths: [planPath] }),
    );
    const started = await run({ kind: "task-start", taskId: "task-center-local", executionId: "exe-center-local" });
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    const progress = await run({
      kind: "task-progress-append",
      taskId: "task-center-local",
      text: "center wrote this",
    });
    assert.equal(progress.outcome, "applied", JSON.stringify(progress));
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("the center admits no unauthenticated source and the edge admits no local ledger write", async () => {
  const { parent, host } = await openModes("ha-center-entrance-negative-");
  try {
    const stranger = {
      ...auth,
      unixSocketOwnerBoundary: { ...auth.unixSocketOwnerBoundary, ownerUid: (process.getuid?.() ?? 0) + 1_000 },
    };
    signOutAt(path.join(parent, "user"));
    const denied = (await host.run(
      "center",
      { kind: "task-create", taskId: "task-center-stranger", title: "Stranger" },
      stranger,
    )) as Receipt;
    assert.equal(denied.outcome, "op_rejected");
    assert.equal(denied.code, "authentication_required");

    // Repository registration does not sign the operator in.
    const bare = path.join(parent, "bare");
    initHarnessRepo(bare, "bare");
    registerDaemonRepo({
      canonicalRoot: bare,
      repoId: "bare",
      mode: "remote-center",
      userRoot: path.join(parent, "user"),
      createConvenienceLinks: false,
    });
    signInAt(path.join(parent, "user"), "writer");
    const refreshed = await host.requestControl({ kind: "refresh", authorityRepoId: "center" }, auth);
    assert.equal(refreshed.outcome, "pending");
    const settledRefresh = await waitForDurableValue(() => {
      const receipt = host.controlReceipt(refreshed.operationId, auth);
      if (receipt.phase === "failed") return receipt;
      if (receipt.phase !== "settled") return null;
      return host.status().repos.some(({ repoId, state }) => repoId === "bare" && state === "attached")
        ? receipt
        : null;
    });
    assert.equal(settledRefresh.phase, "settled");
    await host.attachmentsSettled();
    signOutAt(path.join(parent, "user"));
    const unauthenticated = (await host.run(
      "bare",
      { kind: "task-create", taskId: "task-center-unauthenticated", title: "Unauthenticated" },
      auth,
    )) as Receipt;
    assert.equal(unauthenticated.outcome, "op_rejected");
    assert.equal(unauthenticated.code, "authentication_required");

    signInAt(path.join(parent, "user"), "writer");
    for (const action of [
      { kind: "task-create", taskId: "task-edge-local", title: "Edge local" },
      schedule("edge-probe"),
      { kind: "agent-install", packageSource: path.join(parent, "edge"), expectedVersion: 0 },
    ]) {
      const rejected = (await host.run("edge", action as never, auth)) as Receipt;
      assert.equal(rejected.outcome, "op_rejected", action.kind);
      assert.equal(rejected.code, "fleet_edge_config_invalid", action.kind);
    }
    // Runtime-local execution still belongs to the node that holds the assignment.
    const runNow = (await host.run(
      "center",
      { kind: "schedule-run-now", scheduleId: "center-probe", idempotencyKey: "center-run-now" },
      auth,
    )) as Receipt;
    assert.equal(runNow.code, "repo_mode_requires_center_ingress");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("the authorized Schedule creator and an operator write a remote-center cell", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-center-entrance-system-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initHarnessRepo(root, "center-system");
    const settingsPath = path.join(root, "harness/harness.yaml"),
      settingsBody = readFileSync(settingsPath, "utf8");
    writeFileSync(
      settingsPath,
      writeRepositorySettingsFacet(settingsBody, {
        ...readSettingsFacet(settingsBody),
        delivery: { requireMerged: false, targetBranch: "main" },
      }),
    );
    cell = await openRepoCell({
      repoId: workspaceId("center-system"),
      rootDir: canonicalRoot(root),
      ownerId: "center-system",
      mode: "remote-center",
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Center Codex",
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
    });
    const created = (await cell.run(schedule("node-heartbeat-edge-one") as never, operator)) as Receipt;
    assert.equal(created.outcome, "applied", JSON.stringify(created));

    const packageSource = path.join(root, "source", "center-agent");
    mkdirSync(packageSource, { recursive: true });
    writeFileSync(
      path.join(packageSource, "agent.json"),
      `${JSON.stringify({
        schema: "agent-declaration/v1",
        id: "center-agent",
        name: "Center Agent",
        instructions: "Execute the assigned mission through the canonical action route.",
        runtimes: [{ type: definition.kindId }],
      })}\n`,
    );
    const installed = (await cell.run(
      { kind: "agent-install", packageSource, expectedVersion: 0, idempotencyKey: "center-agent-install" },
      operator,
    )) as Receipt;
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));

    const settings = (await cell.run(
      { kind: "settings-update", deliveryTargetBranch: "release", idempotencyKey: "center-settings" },
      operator,
    )) as Receipt;
    assert.equal(settings.outcome, "applied", JSON.stringify(settings));
    const reader = makeTaskEventReader({ repoId: workspaceId("center-system"), rootDir: canonicalRoot(root) });
    try {
      assert.deepEqual(
        reader
          .read()
          .events.filter((event) => event.schema === "schedule-event/v1")
          .map((event) => [event.type, event.actor.principal.personId, event.source]),
        [["schedule_created", "center-operator", "local"]],
      );
    } finally {
      await reader.drain();
    }
  } finally {
    await cell?.close();
    removeTempRepository(root);
  }
});

test("a center-local write and an edge write race through one queue under expectedVersion", async () => {
  const { parent, host } = await openModes("ha-center-entrance-race-"),
    // The edge entrance speaks for the person its node is registered to at the center.
    owners = await fleetNodeOwners({
      userRoot: path.join(parent, "user"),
      owners: { "edge-one": "writer" },
      repoIds: ["center"],
      localPersonId: "writer",
    });
  try {
    const local = (action: Readonly<Record<string, unknown>>) =>
        host.run("center", action as never, auth) as Promise<Receipt>,
      edge = (action: Readonly<Record<string, unknown>>) =>
        host.run("center", action as never, owners.auth(edgeNode("center", "edge-one"))) as Promise<Receipt>;
    // Independent writes from both entrances serialize: each lands on its own revision.
    const [localCreate, edgeCreate] = await Promise.all([
      local({ kind: "task-create", taskId: "task-race-local", title: "Local" }),
      edge({ kind: "task-create", taskId: "task-race-edge", title: "Edge" }),
    ]);
    assert.equal(localCreate.outcome, "applied", JSON.stringify(localCreate));
    assert.equal(edgeCreate.outcome, "applied", JSON.stringify(edgeCreate));
    assert.notEqual(localCreate.revision, edgeCreate.revision);

    // The same CAS slot from both entrances has exactly one winner; the loser never overwrites it.
    for (const first of ["local", "edge"] as const) {
      const create = (mission: string) => ({ ...schedule(`race-${first}`), mission, idempotencyKey: mission }),
        contenders = { local: () => local(create("center asked")), edge: () => edge(create("edge asked")) },
        receipts = await Promise.all([contenders[first](), contenders[first === "local" ? "edge" : "local"]()]);
      assert.deepEqual(
        receipts.map(({ outcome, code }) => [outcome, code ?? null]).sort(),
        [
          ["applied", null],
          ["op_rejected", "entity_exists"],
        ],
        JSON.stringify(receipts),
      );
    }
    const version = (await local({ kind: "task-create", taskId: "task-race-cas", title: "CAS" })).revision,
      transitions = await Promise.all([
        local({ kind: "task-transition", taskId: "task-race-cas", status: "blocked", expectedVersion: version }),
        edge({
          kind: "task-transition",
          taskId: "task-race-cas",
          status: "cancelled",
          reason: "edge raced the center",
          expectedVersion: version,
        }),
      ]);
    // task-lifecycle/revisionIssues reports a stale expectedVersion as invalid_transition.
    assert.deepEqual(
      transitions.map(({ outcome, code }) => [outcome, code ?? null]).sort(),
      [
        ["applied", null],
        ["op_rejected", "invalid_transition"],
      ],
      JSON.stringify(transitions),
    );
    assert.match(
      String(transitions.find(({ outcome }) => outcome !== "applied")?.rejectionExplanation),
      /expectedVersion equals the canonical Task projection revision at commit time/u,
    );
    const reader = makeTaskEventReader({
      repoId: workspaceId("center"),
      rootDir: canonicalRoot(path.join(parent, "center")),
    });
    try {
      const events = reader.read().events,
        revisions = events.map((event) => event.workspaceRevision);
      assert.deepEqual(
        revisions,
        revisions.map((_, index) => index + 1),
        "the queue assigned one gapless revision per accepted write",
      );
      assert.equal(
        events.filter((event) => event.type === "schedule_created" && event.entity.id.startsWith("race-")).length,
        2,
      );
    } finally {
      await reader.drain();
    }
  } finally {
    await owners.close();
    await host.close();
    removeTempRepository(parent);
  }
});

type ArbiterReceipt = {
  readonly outcome: string;
  readonly code?: string;
  readonly rejectionExplanation?: string | null;
  readonly opId: string;
  readonly evidence?: string;
  readonly packagePath?: string;
};

describe("center arbiter command entrance", () => {
  let ciBin = "";
  const originalPath = process.env.PATH;
  before(() => {
    ciBin = mkdtempSync(path.join(tmpdir(), "ha-center-arbiter-ci-bin-"));
    writeProviderExecutable(
      path.join(ciBin, "gh"),
      'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
    );
    process.env.PATH = `${ciBin}${path.delimiter}${originalPath ?? ""}`;
  });
  after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (ciBin) removeTempRepository(ciBin);
  });

  const person = (
    personId: string,
    executorId: string | null,
    ...groups: readonly ("contributor" | "maintainer" | "admin")[]
  ) =>
    groups.reduce(
      (binding, group) => withPolicyGroup(binding, group),
      withPolicyGroup(
        {
          actor: {
            principal: { personId },
            executor: executorId === null ? null : { kind: "agent" as const, id: executorId },
          },
          source: "local" as const,
          authorizationBindingMode: "declared" as const,
        },
        "contributor",
      ),
    );
  const proposer = person("person-proposer", "proposer-agent", "maintainer"),
    reviewer = person("person-reviewer", null, "maintainer"),
    arbiter = person("person-arbiter", null, "maintainer"),
    secondArbiter = person("person-second-arbiter", null, "maintainer");

  const outcomes = (receipts: readonly ArbiterReceipt[]) =>
    receipts.map(({ outcome, code }) => [outcome, code ?? null]).sort();
  const receiptJson = (receipt: ArbiterReceipt) => JSON.parse(String(receipt.evidence)) as Record<string, unknown>;

  function decisionRepo(rootDir: string): void {
    cloneGoldenFleetGitRepo(rootDir, {
      harnessYaml:
        "layout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  reviewIndependence: execution\n",
      userName: "Center Arbiter Test",
      userEmail: "center-arbiter@example.invalid",
    });
  }

  const proposal = (title: string) =>
    ({
      kind: "decision-propose",
      body: realizedDecisionBody(title),
      jsonInput: JSON.stringify({
        title,
        question: "Should the center record this adjudication?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Record it on the center" }],
        rejected: [{ id: "RJ1", text: "Leave it without an entrance", whyNot: "Nobody could adjudicate" }],
        claims: [{ id: "C1", text: "The center owns the ledger.", loadBearing: true }],
        fulfillments: [],
      }),
    }) as const;

  test("a center-local arbiter reviews, overrides and rejects a Decision while its author cannot review it", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-center-arbiter-decision-"));
    decisionRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("center-arbiter-decision"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "center-arbiter-decision-test",
      mode: "remote-center",
    });
    try {
      const run = (action: Readonly<Record<string, unknown>>, binding: typeof proposer) =>
          cell.run(action as never, binding) as Promise<ArbiterReceipt>,
        propose = async (title: string) => {
          const proposed = await run(proposal(title), proposer);
          assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
          const decisionId = receiptJson(proposed).decisionId as string,
            shown = receiptJson(await run({ kind: "decision-show", decisionId, includeBody: true }, proposer))
              .decision as { readonly currentReviewContentDigest: string };
          return { decisionId, digest: shown.currentReviewContentDigest };
        },
        review = (decisionId: string, digest: string, reviewId: string) => {
          const reportRef = `decisions/decision-${decisionId}/artifacts/reports/${reviewId.slice("review-".length)}.md`,
            target = path.join(rootDir, "harness", ...reportRef.split("/"));
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, "# Independent review\n\nThe current Decision cut was reviewed.\n");
          return {
            kind: "decision-review",
            decisionId,
            reviewId,
            reviewContentDigest: digest,
            verdict: "changes_requested",
            reason: "The proposal needs a named correction.",
            findings: [{ findingId: "finding-1", text: "Name the correction before acceptance." }],
            evidenceChecked: [],
            reportRef,
          };
        };
      // The proposer already exists in the fixture Keycloak realm.
      const { decisionId, digest } = await propose("Center adjudication");

      // Independence is the domain's own check: the center entrance does not let an author review itself.
      const selfReview = await run(review(decisionId, digest, "review-self"), proposer);
      assert.deepEqual(
        [selfReview.outcome, selfReview.code],
        ["op_rejected", "actor_unauthorized"],
        JSON.stringify(selfReview),
      );

      const reviewed = await run(review(decisionId, digest, "review-center"), reviewer);
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const overridden = await run(
        {
          kind: "decision-override-review",
          decisionId,
          reviewContentDigest: digest,
          reviewIds: ["review-center"],
          reason: "The center arbiter explicitly accepts the named disagreement.",
        },
        arbiter,
      );
      assert.equal(overridden.outcome, "applied", JSON.stringify(overridden));
      const rejected = await run(
        { kind: "decision-reject", decisionId, reason: "The center arbiter rejects." },
        arbiter,
      );
      assert.equal(rejected.outcome, "applied", JSON.stringify(rejected));

      // Two arbiters adjudicating one Decision at once: the Decision state machine admits one.
      const raced = await propose("Center adjudication race"),
        reject = (binding: typeof arbiter, reason: string) =>
          run({ kind: "decision-reject", decisionId: raced.decisionId, reason }, binding),
        adjudications = await Promise.all([
          reject(arbiter, "The first arbiter rejects."),
          reject(secondArbiter, "The second arbiter rejects."),
        ]);
      assert.deepEqual(
        outcomes(adjudications),
        [
          ["applied", null],
          ["op_rejected", "invalid_transition"],
        ],
        JSON.stringify(adjudications),
      );
      // Two reviewers claiming one review id on one cut: the first record stands, the second is refused.
      const contested = await propose("Center review race"),
        reviews = await Promise.all(
          [reviewer, secondArbiter].map((binding) =>
            run(review(contested.decisionId, contested.digest, "review-contested"), binding),
          ),
        );
      assert.deepEqual(
        outcomes(reviews),
        [
          ["applied", null],
          ["op_rejected", "invalid_transition"],
        ],
        JSON.stringify(reviews),
      );
      assert.match(
        String(reviews.find(({ outcome }) => outcome !== "applied")?.rejectionExplanation),
        /reviewId=review-contested already exists/u,
      );

      const reader = makeTaskEventReader({ repoId: workspaceId("center-arbiter-decision"), rootDir });
      try {
        const events = reader.read().events,
          of = (id: string, type: string) =>
            events.filter(
              (event) => event.schema === "decision-event/v1" && event.type === type && event.decisionId === id,
            );
        assert.equal(of(raced.decisionId, "decision_rejected").length, 1);
        assert.equal(of(contested.decisionId, "decision_review_recorded").length, 1);
        assert.deepEqual(
          events.map((event) => event.workspaceRevision),
          events.map((_, index) => index + 1),
          "the center queue assigned one gapless revision per accepted write",
        );
      } finally {
        await reader.drain();
      }
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("a center-local reviewer records an Execution Review while the submitting executor cannot", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-center-arbiter-task-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initReviewIndependenceRepo(rootDir);
      writeSettingsFixture(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("center-arbiter-task"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "center-arbiter-task-test",
        mode: "remote-center",
        storage: { nodeTaskMaterializationPolicy: "include_done" },
      });
      const run = (action: Readonly<Record<string, unknown>>, binding: typeof proposer) =>
        cell!.run(action as never, binding) as Promise<ArbiterReceipt>;
      const taskId = "task-center-review",
        executionId = "exec-center-review";
      const created = await run({ kind: "task-create", taskId, title: "Center review" }, proposer);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const visible = await cell.run(
        { kind: "receipt-show", opId: created.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
        proposer,
      );
      assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible));
      assert.equal(Object.hasOwn(visible, "git"), false);
      await realizeTaskPlanFixture(rootDir, String(created.packagePath), (planPath: string) =>
        run({ kind: "doc-submit", paths: [planPath] }, proposer),
      );
      assert.equal((await run({ kind: "task-start", taskId, executionId }, proposer)).outcome, "applied");
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, created.packagePath);
      assert.equal(submissionOutcome(await run({ kind: "task-submit", taskId, executionId }, proposer)), "applied");

      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed independently.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );
      const reports = path.join(rootDir, "harness", String(created.packagePath), "artifacts", "reports");
      mkdirSync(reports, { recursive: true });
      for (const id of ["r-self", "r-center"])
        writeFileSync(path.join(reports, `${id}.md`), `# Review ${id}\n\nPhysical review findings.\n`);
      const review = (reviewId: string, binding: typeof proposer) =>
        run({ kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" }, binding);

      const selfReview = await review("r-self", proposer);
      assert.deepEqual(
        [selfReview.outcome, selfReview.code],
        ["op_rejected", "actor_unauthorized"],
        JSON.stringify(selfReview),
      );
      // Two reviewers recording one review id on one submission: the task state machine admits one.
      const reviews = await Promise.all([review("r-center", reviewer), review("r-center", secondArbiter)]);
      assert.deepEqual(
        outcomes(reviews),
        [
          ["applied", null],
          ["op_rejected", "invalid_transition"],
        ],
        JSON.stringify(reviews),
      );
      assert.match(
        String(reviews.find(({ outcome }) => outcome !== "applied")?.rejectionExplanation),
        /append-only Review history requires a new review id/u,
      );
      const reader = makeTaskEventReader({ repoId: workspaceId("center-arbiter-task"), rootDir });
      try {
        assert.equal(reader.read().events.filter((event) => event.type === "review_recorded").length, 1);
      } finally {
        await reader.drain();
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("the center admits no unauthenticated arbiter and the edge admits no local review command", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-center-arbiter-negative-")),
      userRoot = path.join(parent, "user");
    for (const [repoId, mode] of [
      ["center", "remote-center"],
      ["edge", "remote-edge"],
    ] as const) {
      rosterRepo(path.join(parent, repoId), repoId);
      registerDaemonRepo({
        canonicalRoot: path.join(parent, repoId),
        repoId,
        mode,
        userRoot,
        createConvenienceLinks: false,
      });
    }
    // The node is registered to a person who holds no grant on the center repository.
    const owners = await fleetNodeOwners({
        userRoot,
        owners: { "edge-one": "writer" },
        repoIds: ["center"],
        grantAll: false,
      }),
      host = await openDaemonHost({ daemonId: "center-arbiter", userRoot });
    signInAt(userRoot, "writer");
    try {
      await host.attachmentsSettled();
      const digest = `sha256:${"0".repeat(64)}`,
        commands = [
          { kind: "decision-reject", decisionId: "dec_0000000000000000000000ABCD", reason: "No entrance." },
          {
            kind: "decision-review",
            decisionId: "dec_0000000000000000000000ABCD",
            reviewId: "review-negative",
            reviewContentDigest: digest,
            verdict: "approved",
            reason: "No entrance.",
            findings: [],
            evidenceChecked: [],
            reportRef: "decisions/decision-dec_0000000000000000000000ABCD/artifacts/reports/negative.md",
          },
          {
            kind: "decision-override-review",
            decisionId: "dec_0000000000000000000000ABCD",
            reviewContentDigest: digest,
            reviewIds: ["review-negative"],
            reason: "No entrance.",
          },
          {
            kind: "task-review-execution",
            taskId: "task-negative",
            executionId: "exec-negative",
            reviewId: "review-negative",
            verdict: "approved",
            reason: "No entrance.",
            evidenceChecked: ["tests"],
          },
        ],
        stranger = {
          ...auth,
          unixSocketOwnerBoundary: { ...auth.unixSocketOwnerBoundary, ownerUid: (process.getuid?.() ?? 0) + 1_000 },
        };
      for (const action of commands) {
        const onEdge = (await host.run("edge", action as never, auth)) as ArbiterReceipt;
        const code =
          commandDescriptorForAction(action.kind).admission["remote-edge"] === "via-center-forward"
            ? "fleet_edge_config_invalid"
            : "repo_mode_read_only";
        assert.deepEqual([onEdge.outcome, onEdge.code], ["op_rejected", code], action.kind);
        signOutAt(userRoot);
        const unknown = (await host.run("center", action as never, stranger)) as ArbiterReceipt;
        assert.deepEqual([unknown.outcome, unknown.code], ["op_rejected", "authentication_required"], action.kind);
        // The signed-in principal holds no review scope: the center reaches the same
        // authorization evaluation every other write gets, and that evaluation refuses it.
        signInAt(userRoot, "writer");
        const unprivileged = (await host.run("center", action as never, auth)) as ArbiterReceipt;
        assert.deepEqual(
          [unprivileged.outcome, unprivileged.code],
          ["op_rejected", "authorization_denied"],
          `${action.kind} ${JSON.stringify(unprivileged)}`,
        );
        // An assignment-bound source is evaluated the same way; the mode cell no longer answers for it.
        const assigned = (await host.run(
          "center",
          action as never,
          owners.auth({
            nodeId: "edge-one",
            repoId: "center",
            taskId: "task-negative",
            executionId: "exec-negative",
            viewId: "edge-one_task-negative",
            expiresAt: "2099-01-01T00:00:00.000Z",
            paths: [],
          }),
        )) as ArbiterReceipt;
        assert.deepEqual(
          [assigned.outcome, assigned.code],
          ["op_rejected", "authorization_denied"],
          `${action.kind} ${JSON.stringify(assigned)}`,
        );
      }
    } finally {
      await owners.close();
      await host.close();
      removeTempRepository(parent);
    }
  });
});

type ScheduleRow = {
  readonly scheduleId: string;
  readonly state: string;
  readonly spec: { readonly target: { readonly kind: string } };
  readonly status: { readonly activeRun: unknown; readonly lastRun: { readonly outcome: string } | null };
};

/** The Schedule events one repository accepted, as [type, scheduleId, principal, source]. */
async function scheduleEvents(repoId: string, rootDir: string) {
  const reader = makeTaskEventReader({ repoId: workspaceId(repoId), rootDir: canonicalRoot(rootDir) });
  try {
    return reader
      .read()
      .events.filter((event) => event.schema === "schedule-event/v1")
      .map((event) => [event.type, event.entity.id, event.actor.principal.personId, event.source]);
  } finally {
    await reader.drain();
  }
}

/**
 * One daemon host owning one repository in the given mode. Both seeded Schedules and the agent
 * Schedule created at 03:12:00.100 fall due inside the admission window once the clock reads 03:17.
 */
async function fireDueOccurrences(mode: DaemonRepoMode, identityDrift = false) {
  const parent = mkdtempSync(path.join(tmpdir(), `ha-center-builtin-${mode}-`)),
    rootDir = path.join(parent, "repo"),
    clock = { value: "2026-10-02T03:12:00.100Z" };
  rosterRepo(rootDir, "repo");
  registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "repo",
    mode,
    userRoot: path.join(parent, "user"),
    createConvenienceLinks: false,
  });
  signInPolicyTestUser(path.join(parent, "user"), "writer", ["repo"], "admin");
  const host = await openDaemonHost({
    daemonId: `center-builtin-${mode}`,
    userRoot: path.join(parent, "user"),
    now: () => clock.value,
  });
  const run = (action: Readonly<Record<string, unknown>>) =>
      host.run("repo", action as never, auth) as Promise<Receipt & { readonly schedules?: readonly ScheduleRow[] }>,
    list = async () => (await run({ kind: "schedule-list" })).schedules ?? [];
  try {
    await host.attachmentsSettled();
    await seedBuiltinSchedules({
      cell: { run: (action) => run(action) },
      binding: withPolicyGroup(
        { actor: { principal: { personId: "writer" }, executor: null }, source: "local" as const },
        "admin",
      ),
    });
    const seeded = await list();
    assert.equal((await run(schedule("agent-probe"))).outcome, "applied");
    if (identityDrift) signInPolicyTestUser(path.join(parent, "user"), "current-owner", ["repo"], "admin");
    clock.value = "2026-10-02T03:17:00.500Z";
    // A Schedule write refreshes the scheduler; reads do not re-arm timers.
    assert.equal(
      (await run({ kind: "schedule-disable", scheduleId: builtinNightlyReckoningScheduleId })).outcome,
      "no_changes",
    );
    // Wait for the builtin Schedule itself: in local mode the agent occurrence can settle first.
    const builtinPending = (current: readonly ScheduleRow[]) =>
      current.find(({ scheduleId }) => scheduleId === builtinLedgerBackupScheduleId)?.status.lastRun == null;
    // Filesystem writes are not a notification that this cell's projection has caught up.
    // Read the durable Schedule result; node:test's timeout remains the only hang guard.
    const rows = await waitForDurableValue(async () => {
      const rows = await list();
      return builtinPending(rows) ? null : rows;
    });
    const events = await scheduleEvents("repo", rootDir),
      backups = existsSync(path.join(rootDir, scheduledLedgerBackupRoot))
        ? readdirSync(path.join(rootDir, scheduledLedgerBackupRoot))
        : [];
    const manual = await run({
      kind: "schedule-run-now",
      scheduleId: builtinLedgerBackupScheduleId,
      idempotencyKey: "operator-run-now",
    });
    return {
      seeded: seeded.map(({ scheduleId, state, spec }) => [scheduleId, state, spec.target.kind]),
      rows: new Map(rows.map((row) => [row.scheduleId, row])),
      manual,
      events,
      backups,
    };
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
}

const seededRows = [
  [builtinLedgerBackupScheduleId, "armed", "builtin"],
  [builtinNightlyReckoningScheduleId, "paused", "agent-unconfigured"],
];

test(
  "a remote-center daemon seeds, claims, executes, and settles its builtin Schedule",
  { timeout: 120_000 },
  async () => {
    const center = await fireDueOccurrences("remote-center");
    assert.deepEqual(center.seeded, seededRows);
    assert.equal(center.rows.get(builtinLedgerBackupScheduleId)?.status.lastRun?.outcome, "succeeded");
    assert.equal(center.rows.get(builtinLedgerBackupScheduleId)?.status.activeRun, null);
    assert.equal(center.backups.length, 1);
    assert.deepEqual(
      center.events.filter(([, scheduleId]) => scheduleId === builtinLedgerBackupScheduleId),
      ["schedule_created", "schedule_occurrence_claimed", "schedule_run_settled"].map((type) => [
        type,
        builtinLedgerBackupScheduleId,
        "writer",
        "local",
      ]),
    );
    // The agent occurrence was just as due: it belongs to the edge holding its occurrence claim, so the
    // center neither claims it nor writes it off as missed.
    assert.deepEqual(
      center.events.filter(([, scheduleId]) => scheduleId === "agent-probe").map(([type]) => type),
      ["schedule_created"],
    );
    assert.equal(center.rows.get("agent-probe")?.status.activeRun, null);
    // Host-level manual execution remains restricted to the authenticated node entrance.
    assert.equal(center.manual.outcome, "op_rejected");
    assert.equal(center.manual.code, "repo_mode_requires_center_ingress");
  },
);

test("a local daemon still claims both its builtin and its agent occurrences", { timeout: 120_000 }, async () => {
  const local = await fireDueOccurrences("local");
  assert.deepEqual(local.seeded, seededRows);
  assert.equal(local.rows.get(builtinLedgerBackupScheduleId)?.status.lastRun?.outcome, "succeeded");
  assert.equal(
    local.events.some(([type, scheduleId]) => type === "schedule_occurrence_claimed" && scheduleId === "agent-probe"),
    true,
  );
  assert.equal(local.manual.outcome, "applied", JSON.stringify(local.manual));
});

test(
  "a builtin Schedule survives creator identity drift while a user Schedule stays creator-bound",
  { timeout: 120_000 },
  async () => {
    const migrated = await fireDueOccurrences("local", true);
    assert.equal(migrated.rows.get(builtinLedgerBackupScheduleId)?.status.lastRun?.outcome, "succeeded");
    assert.equal(migrated.rows.get(builtinLedgerBackupScheduleId)?.status.activeRun, null);
    assert.equal(migrated.rows.get("agent-probe")?.status.lastRun, null);
    assert.equal(migrated.rows.get("agent-probe")?.status.activeRun, null);
    assert.deepEqual(
      migrated.events.filter(([, scheduleId]) => scheduleId === "agent-probe").map(([type]) => type),
      ["schedule_created"],
    );
  },
);

test("a remote-center cell admits the daemon scheduler only on builtin occurrences", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-center-builtin-cell-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initHarnessRepo(root, "center-builtin-cell");
    cell = await openRepoCell({
      repoId: workspaceId("center-builtin-cell"),
      rootDir: canonicalRoot(root),
      ownerId: "center-builtin-cell",
      mode: "remote-center",
      runtimeInstances: () => [],
    });
    const scheduler = withPolicyGroup(
        { actor: { principal: { personId: "writer" }, executor: null }, source: "local" as const },
        "admin",
      ),
      run = (action: Readonly<Record<string, unknown>>, binding = scheduler) =>
        cell!.run(action as never, binding) as Promise<Receipt>,
      show = async (scheduleId: string) =>
        ((await run({ kind: "schedule-show", scheduleId })) as unknown as { readonly schedule: ScheduleRow }).schedule;
    await seedBuiltinSchedules({ cell, binding: scheduler });
    assert.equal((await run(schedule("agent-probe"))).outcome, "applied");

    const fired = await run({
      kind: "schedule-run-now",
      scheduleId: builtinLedgerBackupScheduleId,
      idempotencyKey: "center-builtin-fire",
    });
    assert.equal(fired.outcome, "applied", JSON.stringify(fired));
    assert.equal((await show(builtinLedgerBackupScheduleId)).status.lastRun?.outcome, "succeeded");

    // Each of N edges reaches the center through its own authenticated node identity; none can claim a builtin occurrence.
    for (const nodeId of ["edge-one", "edge-two"]) {
      const edge = await run(
        { kind: "schedule-run-now", scheduleId: builtinLedgerBackupScheduleId, idempotencyKey: `${nodeId}-fire` },
        { ...scheduler, source: { kind: "node", nodeId } },
      );
      assert.deepEqual([edge.outcome, edge.code], ["op_rejected", "schedule_builtin_local_only"], nodeId);
    }

    // The center is never the executor of an agent occurrence, whichever trigger action asks.
    for (const action of [
      { kind: "schedule-run-now", scheduleId: "agent-probe", idempotencyKey: "center-agent-fire" },
      {
        kind: "schedule-claim",
        scheduleId: "agent-probe",
        scheduledFor: "2026-10-02T03:17:00.000Z",
        idempotencyKey: "center-agent-claim",
      },
      {
        kind: "schedule-missed",
        scheduleId: "agent-probe",
        from: "2026-10-02T03:17:00.000Z",
        to: "2026-10-02T03:17:00.000Z",
        count: 1,
        reason: "scheduler_unavailable",
        observedDefinitionRevision: 1,
        idempotencyKey: "center-agent-missed",
      },
    ]) {
      const rejected = await run(action);
      assert.deepEqual([rejected.outcome, rejected.code], ["op_rejected", "repo_mode_requires_center_ingress"]);
    }
    assert.equal((await show("agent-probe")).status.activeRun, null);
  } finally {
    await cell?.close();
    removeTempRepository(root);
  }
});
