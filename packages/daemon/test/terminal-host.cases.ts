// Consolidated test case bodies for terminal-host.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { sha256Bytes } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { waitForArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { credentialPort, runCredentialCommand } from "../src/daemon-host/agent-runtime-credential-port.ts";
import {
  openRuntimeInstanceStore,
  type RuntimeInstallationWitness,
} from "../src/daemon-host/agent-runtime-instances.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { relayDaemonTerminal } from "../src/daemon-host/client/terminal-relay.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { fixtureDaemonHello } from "./fixtures/daemon-hello.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createTerminalRelayCases() {
  let case0!: Wave13CaseFn;
  case0 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-terminal-relay-")),
      socketPath = localUserDaemonEndpoint(parent, "terminal-relay"),
      stdin = new PassThrough() as PassThrough & { setRawMode: (mode: boolean) => void };
    let connections = 0,
      hellos = 0,
      inputParams: unknown,
      streamSocket: net.Socket | undefined,
      inputSeen!: () => void,
      attachSeen!: () => void;
    const input = new Promise<void>((resolve) => {
        inputSeen = resolve;
      }),
      attached = new Promise<void>((resolve) => {
        attachSeen = resolve;
      }),
      server = net.createServer((socket) => {
        connections += 1;
        let buffered = "";
        socket.on("data", (chunk) => {
          buffered += String(chunk);
          for (;;) {
            const newline = buffered.indexOf("\n");
            if (newline < 0) break;
            const request = JSON.parse(buffered.slice(0, newline)) as { id: number; method: string; params?: unknown };
            buffered = buffered.slice(newline + 1);
            if (request.method === "protocol.hello") {
              hellos += 1;
              reply(socket, request.id, fixtureDaemonHello());
            } else if (request.method === "repo.terminal.attach") {
              streamSocket = socket;
              attachSeen();
              reply(socket, request.id, {
                schema: "terminal-attach/v1",
                ok: true,
                sessionId: "session-1",
                attachmentId: "attachment-1",
                daemonGeneration: 1,
                status: "attached",
                replayFromSeq: 1,
                outputSeq: 0,
              });
            } else if (request.method === "repo.terminal.input") {
              inputParams = request.params;
              reply(socket, request.id, { ok: true });
              inputSeen();
            } else if (request.method === "repo.terminal.sessions.list")
              reply(socket, request.id, { sessions: [{ sessionId: "session-1", exitCode: 0 }] });
            else reply(socket, request.id, { ok: true });
          }
        });
      });
    stdin.setRawMode = () => undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        server.listen(socketPath, resolve);
      });
      const relay = relayDaemonTerminal({
        socketPath,
        repoId: "repo-1",
        sessionId: "session-1",
        write: () => undefined,
        stdin,
      });
      await attached;
      assert.notEqual(streamSocket, undefined);
      stdin.write("x");
      await input;
      streamSocket!.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "repo.terminal.attach.frame",
          params: {
            schema: "terminal-attach-event/v1",
            sessionId: "session-1",
            seq: 1,
            kind: "exit",
            utf8: "",
            droppedThrough: null,
            occurredAt: "2026-09-12T00:00:00.000Z",
          },
        })}\n`,
      );
      assert.equal(await relay, 0);
      assert.deepEqual(inputParams, {
        repo: { repoId: "repo-1" },
        payload: { sessionId: "session-1", daemonGeneration: 1, clientSeq: 1, utf8: "x" },
      });
      assert.equal(connections, 2, "the stream and all control calls must use one socket each");
      assert.equal(hellos, 2, "the relay must send one hello for its stream and one for its control connection");
    } finally {
      stdin.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempRepository(parent);
    }
  };

  function reply(socket: net.Socket, id: number, result: Record<string, unknown>): void {
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }
  return { case0 };
}

export function createTerminalAwaitsRetirementCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  let case5!: Wave13CaseFn;
  let case6!: Wave13CaseFn;
  let case7!: Wave13CaseFn;
  const actorIdentity = {
    principal: { personId: "person-await" },
    executor: { kind: "agent" as const, id: "awaits-worker" },
  };

  const holder = withPolicyGroup({ actor: actorIdentity, source: "local" as const }, "admin");

  const human = withPolicyGroup(
    { actor: { principal: { personId: "person-await" }, executor: null }, source: "local" as const },
    "admin",
  );

  const reviewer = withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-reviewer" },
        executor: { kind: "agent" as const, id: "reviewer-agent" },
      },
      source: "local" as const,
    },
    "admin",
  );

  interface Cell {
    run: (action: Record<string, unknown>, binding?: unknown) => Promise<Record<string, unknown>>;
    read: (method: string, payload?: Record<string, unknown>, binding?: unknown) => Promise<any>;
    close: () => Promise<void>;
  }

  async function withCell(
    name: string,
    run: (cell: Cell, rootDir: string) => Promise<void>,
    prepare?: (rootDir: string) => void,
  ): Promise<void> {
    const rootDir = mkdtempSync(path.join(tmpdir(), `${name}-`));
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      git(rootDir, "branch", "-M", "main");
      writeFileSync(path.join(rootDir, ".gitignore"), "harness/\n.worktrees/\n");
      git(rootDir, "add", ".gitignore");
      git(rootDir, "commit", "-qm", "test: fixture exclusions");
      prepare?.(rootDir);
      cell = (await openRepoCell({
        repoId: workspaceId(name),
        rootDir: canonicalRoot(rootDir),
        ownerId: name,
      })) as unknown as Cell;
      await run(cell, rootDir);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  }

  async function createTask(cell: Cell, taskId: string, title: string): Promise<string> {
    const created = await cell.run({ kind: "task-create", taskId, title }, holder);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell as never, String(created.opId), holder as never);
    return String(created.packagePath);
  }

  async function relateAwaits(cell: Cell, sourceRef: string, rationale: string): Promise<void> {
    const related = await cell.run(
      {
        kind: "relation-relate",
        sourceRef,
        targetRef: "person/person-await",
        relationType: "awaits",
        rationale,
        expectedVersion: 0,
      },
      holder,
    );
    assert.equal(related.outcome, "applied", JSON.stringify(related));
  }

  async function relationRows(
    cell: Cell,
    query: Record<string, unknown>,
  ): Promise<readonly { readonly relationId: string; readonly state: string; readonly relationType: string }[]> {
    const listed = await cell.run({ kind: "relation-list", ...query }, holder);
    assert.equal(listed.outcome, "applied", JSON.stringify(listed));
    return JSON.parse(String(listed.evidence)).rows;
  }

  function decisionProposal(title: string, question: string) {
    return {
      kind: "decision-propose",
      body: `# ${title}\n\n## 背景\n\nProposals can reach terminal states.\n\n## 权衡\n\nCompare states.\n\n## 结论\n\nRetire waits with the transition.\n`,
      jsonInput: JSON.stringify({
        title,
        question,
        riskTier: "medium",
        urgency: "high",
        vertical: "default",
        preset: "default",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Retire them" }],
        rejected: [{ id: "RJ1", text: "Leave them", whyNot: "Zombie waits" }],
        claims: [],
        fulfillments: [],
      }),
    } as const;
  }

  case0 = async () => {
    const name = "terminal-awaits-cancel";
    await withCell(name, async (cell, rootDir) => {
      await createTask(cell, "task_cancel_me", "Cancel me");
      await createTask(cell, "task_alive", "Stay alive");
      await relateAwaits(cell, "task/task_cancel_me", "question: 还需要继续吗?");
      await relateAwaits(cell, "task/task_alive", "consent: 这个方案可以吗?");
      const depended = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: "task/task_cancel_me",
          targetRef: "task/task_alive",
          relationType: "depends-on",
          rationale: "Cancellation fixture dependency",
          expectedVersion: 0,
        },
        holder,
      );
      assert.equal(depended.outcome, "applied", JSON.stringify(depended));
      assert.deepEqual(
        (await relationRows(cell, { source: "task/task_cancel_me", relationType: "awaits" })).map(({ state }) => state),
        ["active"],
      );

      const cancelled = await cell.run(
        { kind: "task-transition", taskId: "task_cancel_me", status: "cancelled", reason: "No longer needed." },
        holder,
      );
      assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));

      assert.deepEqual(
        (await relationRows(cell, { source: "task/task_cancel_me", relationType: "awaits" })).map(({ state }) => state),
        ["retired"],
        "the cancelled task's awaits edge retires with the terminal transition",
      );
      assert.deepEqual(
        (await relationRows(cell, { source: "task/task_alive", relationType: "awaits" })).map(({ state }) => state),
        ["active"],
        "another entity's awaits edge is untouched",
      );
      assert.deepEqual(
        (await relationRows(cell, { source: "task/task_cancel_me", relationType: "depends-on" })).map(
          ({ state }) => state,
        ),
        ["active"],
        "a non-awaits edge from the terminal task is untouched",
      );
      const retiredEvents = makeTaskEventReader({ repoId: workspaceId(name), rootDir })
        .read()
        .events.filter((event) => event.schema === "relation-event/v1" && event.type === "relation_retired");
      assert.equal(retiredEvents.length, 1, "exactly the one awaits edge retired");
      const retired = retiredEvents[0]!;
      assert.match(String((retired.payload as { readonly reason: string }).reason), /task_cancel_me/u);
      assert.match(String((retired.payload as { readonly reason: string }).reason), /cancelled/u);
      assert.notEqual(retired.opId, String(cancelled.opId), "the retirement is its own derived operation");
    });
  };

  case1 = async () => {
    const name = "terminal-awaits-reject";
    await withCell(name, async (cell) => {
      const first = await cell.run(decisionProposal("Reject fixture", "Reject this one?"), holder),
        second = await cell.run(decisionProposal("Proposed sibling", "Keep this one proposed?"), holder);
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      assert.equal(second.outcome, "applied", JSON.stringify(second));
      const rejectedId = JSON.parse(String(first.evidence)).decisionId as string,
        proposedId = JSON.parse(String(second.evidence)).decisionId as string;
      await relateAwaits(cell, `decision/${rejectedId}`, "consent: 同意这个方案吗?");
      await relateAwaits(cell, `decision/${proposedId}`, "question: 这个问题还成立吗?");

      const rejected = await cell.run(
        { kind: "decision-reject", decisionId: rejectedId, reason: "The proposal no longer holds." },
        human,
      );
      assert.equal(rejected.outcome, "applied", JSON.stringify(rejected));

      assert.deepEqual(
        (await relationRows(cell, { source: `decision/${rejectedId}`, relationType: "awaits" })).map(
          ({ state }) => state,
        ),
        ["retired"],
        "the rejected Decision's awaits edge retires with the transition",
      );
      assert.deepEqual(
        (await relationRows(cell, { source: `decision/${proposedId}`, relationType: "awaits" })).map(
          ({ state }) => state,
        ),
        ["active"],
        "a still-proposed Decision's awaits edge is untouched",
      );
    });
  };

  case2 = async () => {
    const name = "terminal-awaits-supersede";
    await withCell(name, async (cell) => {
      const proposed = await cell.run(decisionProposal("Supersede fixture", "Supersede this one?"), holder);
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string;
      await relateAwaits(cell, `decision/${decisionId}`, "consent: 采纳前请确认。");
      const accepted = await cell.run(
        {
          kind: "decision-accept",
          decisionId,
          rationale: "Accepted on the fixture's own authority.",
          judgmentOnlyRationale: "Supersede fixture accepts on direct human judgment.",
        },
        human,
      );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));

      const superseded = await cell.run({ kind: "decision-transition", decisionId, targetState: "superseded" }, holder);
      assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));

      assert.deepEqual(
        (await relationRows(cell, { source: `decision/${decisionId}`, relationType: "awaits" })).map(
          ({ state }) => state,
        ),
        ["retired"],
        "the superseded Decision's awaits edge retires with the transition",
      );
    });
  };

  case3 = async () => {
    await withCell("terminal-awaits-proposed-supersede", async (cell) => {
      const prior = await cell.run(
          decisionProposal("Prior proposal", "Should the prior proposal remain open?"),
          holder,
        ),
        priorId = String(JSON.parse(String(prior.evidence)).decisionId),
        replacement = await cell.run(
          decisionProposal("Replacement proposal", "Does the replacement proposal supersede the prior one?"),
          holder,
        ),
        replacementId = String(JSON.parse(String(replacement.evidence)).decisionId);
      assert.equal(prior.outcome, "applied", JSON.stringify(prior));
      assert.equal(replacement.outcome, "applied", JSON.stringify(replacement));
      await relateAwaits(cell, `decision/${priorId}`, "consent: Is the old proposal still valid?");

      const direct = await cell.run(
          { kind: "decision-transition", decisionId: priorId, targetState: "superseded" },
          holder,
        ),
        related = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${replacementId}`,
            targetRef: `decision/${priorId}`,
            relationType: "supersedes",
            rationale: "The replacement proposal supersedes this draft.",
            expectedVersion: 0,
          },
          holder,
        );
      assert.equal(direct.code, "invalid_transition");
      assert.equal(related.outcome, "applied", JSON.stringify(related));
      assert.equal(
        JSON.parse(String((await cell.run({ kind: "decision-show", decisionId: priorId }, holder)).evidence)).decision
          .state,
        "superseded",
      );
      assert.deepEqual(
        (await relationRows(cell, { source: `decision/${priorId}`, relationType: "awaits" })).map(({ state }) => state),
        ["retired"],
      );
      const agenda = await cell.read("repo.agenda.read", { limit: 50 }, holder);
      assert.equal(
        agenda.awaitingDecision.some(({ decisionId }: { readonly decisionId: string }) => decisionId === priorId),
        false,
      );
      assert.equal(
        agenda.awaitingYou.some(({ sourceRef }: { readonly sourceRef: string }) => sourceRef === `decision/${priorId}`),
        false,
      );
      assert.equal(
        agenda.awaitingDecision.some(({ decisionId }: { readonly decisionId: string }) => decisionId === replacementId),
        true,
      );
    });
  };

  case4 = async () => {
    const name = "terminal-awaits-cancel-docs";
    await withCell(name, async (cell, rootDir) => {
      const taskId = "task_cancel_docs",
        packagePath = await createTask(cell, taskId, "Cancel with documents");
      await relateAwaits(cell, `task/${taskId}`, "question: 文档一起收掉吗?");
      const planPath = `${packagePath}/task_plan.md`,
        authored = path.join(rootDir, "harness", planPath),
        originalBody = readFileSync(authored, "utf8"),
        body = `${originalBody}\n## Appendix\n\nCancelled with a carried document.\n`,
        claimRef = `doc-sync-claims/${taskId}-cancel`;
      mkdirSync(path.join(rootDir, ".harness", "doc-sync-claims"), { recursive: true });
      writeFileSync(path.join(rootDir, ".harness", claimRef), body);
      const cancelled = await cell.run(
        {
          kind: "task-transition",
          taskId,
          status: "cancelled",
          reason: "No longer needed, with a carried document.",
          docChanges: [
            {
              path: planPath,
              baseBlobSha256: sha256Bytes(Buffer.from(originalBody)),
              policyId: "markdown-body-replaceable/v1",
              candidate: {
                ref: claimRef,
                sha256: sha256Bytes(Buffer.from(body)),
                size: Buffer.byteLength(body),
                mediaType: "text/markdown",
              },
            },
          ],
        },
        holder,
      );
      assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
      assert.deepEqual(
        (await relationRows(cell, { source: `task/${taskId}`, relationType: "awaits" })).map(({ state }) => state),
        ["retired"],
        "the doc-carrying cancellation retires the awaits edge in the same command",
      );
    });
  };

  case5 = async () => {
    const name = "terminal-awaits-done";
    const taskId = "task_complete_me",
      executionId = "execution-complete-me";
    await withCell(
      name,
      async (cell, rootDir) => {
        const packagePath = await createTask(cell, taskId, "Complete me");
        await relateAwaits(cell, `task/${taskId}`, "acceptance: 请验收交付。");
        await realizeTaskPlanFixture(rootDir, packagePath, (documentPath) =>
          cell.run({ kind: "doc-submit", paths: [documentPath] }, holder),
        );
        assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, holder)).outcome, "applied");
        writeFileSync(
          path.join(rootDir, "harness", packagePath, "closeout.md"),
          "## Summary\nCompleted the terminal awaits retirement fixture.\n" +
            "## Verification\nIntegration assertions cover the awaits retirement.\n" +
            "## Residual Risk\nNone.\n" +
            "## Same Mechanism Elsewhere\nThe cancelled-task path covers the plain lifecycle runtime.\n",
        );
        assert.equal((await cell.run({ kind: "doc-submit", taskId }, holder)).outcome, "applied");
        let submitted = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
        for (let attempt = 0; submitted.outcome === "pending" && attempt < 4; attempt += 1) {
          await waitForFixturePublication(cell as never, String(submitted.opId), holder as never);
          submitted = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
        }
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

        await waitForFixturePublication(cell as never, String(submitted.opId), holder as never);
        const reviewId = "review-terminal-awaits",
          reportPath = `${packagePath}/artifacts/reports/terminal-awaits.md`;
        mkdirSync(path.join(rootDir, "harness", packagePath, "artifacts", "reports"), { recursive: true });
        writeFileSync(
          path.join(rootDir, "harness", reportPath),
          "# Review\nVerified the completion evidence for the awaits retirement fixture.\n",
        );
        assert.equal((await cell.run({ kind: "doc-submit", paths: [reportPath] }, holder)).outcome, "applied");
        writeFileSync(
          path.join(rootDir, "review.json"),
          JSON.stringify({
            verdict: "approved",
            reason: "Verified delivery cut.",
            evidenceChecked: ["closeout sections"],
            findings: [],
            resolutions: [],
          }),
        );
        const reviewed = await cell.run(
          { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" },
          reviewer,
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const consent = await cell.run({ kind: "task-review-consent", taskId, executionId, reviewId }, holder);
        assert.equal(consent.outcome, "applied", JSON.stringify(consent));

        const completed = await cell.run({ kind: "task-complete", taskId, executionId }, holder);
        assert.equal(completed.outcome, "applied", JSON.stringify(completed));
        assert.deepEqual(
          (await relationRows(cell, { source: `task/${taskId}`, relationType: "awaits" })).map(({ state }) => state),
          ["retired"],
          "the done task's awaits edge retires with the completion",
        );
      },
      (rootDir) => {
        const ledger = path.join(rootDir, "harness");
        mkdirSync(ledger);
        initRepo(ledger);
        writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
      },
    );
  };

  case6 = async () => {
    await withCell("terminal-decision-stray-sync", async (cell, rootDir) => {
      const proposed = await cell.run(
        decisionProposal("Stray artifact cleanup", "Can stray artifacts archive?"),
        holder,
      );
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = String(JSON.parse(String(proposed.evidence)).decisionId),
        decisionRelDir = `decisions/decision-${decisionId}`,
        decisionDir = path.join(rootDir, "harness", decisionRelDir),
        accepted = await cell.run(
          {
            kind: "decision-accept",
            decisionId,
            rationale: "Accepted to exercise outcome_retired settlement.",
            judgmentOnlyRationale: "Test fixture accepts on human authority.",
          },
          human,
        );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      await waitForFixturePublication(cell as never, String(accepted.opId), holder as never);

      const retired = await cell.run(
        { kind: "decision-transition", decisionId, targetState: "outcome_retired" },
        holder,
      );
      assert.equal(retired.outcome, "applied", JSON.stringify(retired));
      await waitForFixturePublication(cell as never, String(retired.opId), holder as never);
      assert.equal(existsSync(decisionDir), false, "zero-hold outcome_retired removes decision dir");
      const retiredDecisionBody = String(
        (await cell.run({ kind: "doc-show", path: `${decisionRelDir}/decision.md`, raw: true }, holder)).evidence,
      );
      assert.match(retiredDecisionBody, /^state: outcome_retired$/mu);

      // Simulate un-ingested legacy reviewer outputs + nested empty shell inside the terminal decision dir.
      const reportMdRel = `${decisionRelDir}/artifacts/reports/dispatch_legacy.md`,
        reportJsonRel = `${decisionRelDir}/artifacts/reports/dispatch_legacy.json`,
        reportMdBody = "# Legacy Decision Review\n\nArchived directly from terminal directory.\n",
        reportJsonBody = '{"verdict":"approved","dispatch":"dispatch_legacy"}\n';
      mkdirSync(path.join(decisionDir, "artifacts", "reports"), { recursive: true });
      mkdirSync(path.join(decisionDir, "artifacts", "empty", "deep"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness", reportMdRel), reportMdBody);
      writeFileSync(path.join(rootDir, "harness", reportJsonRel), reportJsonBody);

      // Pre-sync doc-materialize --all must never delete un-ingested local reports.
      const preMaterialize = await cell.run({ kind: "doc-materialize", paths: [], all: true }, holder);
      assert.equal(preMaterialize.outcome, "applied", JSON.stringify(preMaterialize));
      assert.equal(readFileSync(path.join(rootDir, "harness", reportMdRel), "utf8"), reportMdBody);
      assert.equal(readFileSync(path.join(rootDir, "harness", reportJsonRel), "utf8"), reportJsonBody);

      // doc-submit archives both opaque artifacts into document_history, clears the directory, and keeps raw recall intact.
      const submitted = await cell.run({ kind: "doc-submit", paths: [reportMdRel, reportJsonRel] }, holder);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await waitForFixturePublication(cell as never, String(submitted.opId), holder as never);
      assert.equal(existsSync(decisionDir), false, "post-submit settlement prunes dir and nested empty shells");

      const shownDecision = await cell.run(
          { kind: "doc-show", path: `${decisionRelDir}/decision.md`, raw: true },
          holder,
        ),
        shownMd = await cell.run({ kind: "doc-show", path: reportMdRel, raw: true }, holder),
        shownJson = await cell.run({ kind: "doc-show", path: reportJsonRel, raw: true }, holder),
        shownMeta = JSON.parse(
          String((await cell.run({ kind: "decision-show", decisionId }, holder)).evidence),
        ).decision;
      assert.equal(shownDecision.evidence, retiredDecisionBody);
      assert.equal(shownMd.evidence, reportMdBody);
      assert.equal(shownJson.evidence, reportJsonBody);
      assert.equal(shownMeta.materializationState, "dematerialized_terminal");
    });
  };

  case7 = async () => {
    await withCell("terminal-decision-held-release", async (cell, rootDir) => {
      const taskId = "task_hold_release",
        proposed = await cell.run(
          decisionProposal("Held retirement", "Does task hold keep Decision until cancel?"),
          holder,
        );
      await createTask(cell, taskId, "Holder task");
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = String(JSON.parse(String(proposed.evidence)).decisionId),
        decisionDir = path.join(rootDir, "harness", `decisions/decision-${decisionId}`),
        accepted = await cell.run(
          {
            kind: "decision-accept",
            decisionId,
            rationale: "Accepted prior to Task hold.",
            judgmentOnlyRationale: "Test fixture accepts on human authority.",
          },
          human,
        );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      const held = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: `task/${taskId}`,
          targetRef: `decision/${decisionId}`,
          relationType: "implements",
          rationale: "Active Task implements this Decision.",
          expectedVersion: 0,
        },
        holder,
      );
      assert.equal(held.outcome, "applied", JSON.stringify(held));

      const retired = await cell.run(
        { kind: "decision-transition", decisionId, targetState: "outcome_retired" },
        holder,
      );
      assert.equal(retired.outcome, "applied", JSON.stringify(retired));
      await waitForFixturePublication(cell as never, String(retired.opId), holder as never);
      const heldDecision = JSON.parse(
        String((await cell.run({ kind: "decision-show", decisionId }, holder)).evidence),
      ).decision;
      assert.equal(heldDecision.materializationState, "materialized");
      const decisionBody = readFileSync(path.join(decisionDir, "decision.md"), "utf8");

      const cancelled = await cell.run(
        { kind: "task-transition", taskId, status: "cancelled", reason: "Release held Decision." },
        holder,
      );
      assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
      await waitForFixturePublication(cell as never, String(cancelled.opId), holder as never);

      const releasedDecision = JSON.parse(
        String((await cell.run({ kind: "decision-show", decisionId }, holder)).evidence),
      ).decision;
      assert.equal(releasedDecision.materializationState, "dematerialized_terminal");
      assert.equal(existsSync(decisionDir), false, "releasing the last hold removes the Decision directory");
      const recalled = await cell.run(
        { kind: "doc-show", path: `decisions/decision-${decisionId}/decision.md`, raw: true },
        holder,
      );
      assert.equal(recalled.evidence, decisionBody);
    });
  };
  return { case0, case1, case2, case3, case4, case5, case6, case7 };
}

export function createWriteQueueExternalCallsCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  // Each test injects one external command that never answers until the test releases it (or deletes its
  // directory), then proves an unrelated write to the same repository is still accepted.
  const binding = withPolicyGroup(
    { actor: { principal: { personId: "person-write-queue" }, executor: null }, source: "local" as const },
    "contributor",
  );

  // Waits settle on the receipts production itself bounds (the write-queue timeouts under test);
  // the runner's per-file timeout is the last resort if one of those bounds is ever lost.

  case0 = async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-submit-no-ci-read-")),
      rootDir = path.join(parent, "repo"),
      stubDir = path.join(parent, "bin"),
      invoked = path.join(parent, "gh.invoked"),
      originalPath = process.env.PATH,
      repoId = workspaceId("submit-no-ci-read"),
      taskId = "task-submit-no-ci-read",
      executionId = "execution-submit-no-ci-read";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      mkdirSync(rootDir);
      mkdirSync(stubDir);
      writeFileSync(path.join(stubDir, "gh"), `#!/bin/sh\n: > '${invoked}'\nsleep 1\nprintf '[]\\n'\n`, {
        mode: 0o755,
      });
      initRepo(rootDir);
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness/harness.yaml"), "settings:\n");
      process.env.PATH = `${stubDir}${path.delimiter}${originalPath ?? ""}`;
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "submit-no-ci-read-center",
        now: () => "2026-09-20T02:00:00.000Z",
      });
      const created = await cell.run({ kind: "task-create", taskId, title: "Submit without CI read" }, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      const packagePath = String((created as { readonly packagePath?: unknown }).packagePath);
      await realizeTaskPlanFixture(
        rootDir,
        packagePath,
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Submit without CI read",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
      const deliveryRoot = path.join(rootDir, ".worktrees", taskId);
      writeFileSync(path.join(deliveryRoot, "README.md"), "# Submit without CI read\n");
      git(deliveryRoot, "add", "README.md");
      git(deliveryRoot, "commit", "-qm", "test: add submit delivery");
      const closeoutPath = `${packagePath}/closeout.md`,
        commitSha = git(deliveryRoot, "rev-parse", "HEAD"),
        closeout = (claim: string) =>
          `# Closeout\n\n## Summary\n\n${claim}\n\n` +
          "## Verification\n\nThe isolated integration test verifies submit latency and event identity.\n\n" +
          "## Residual Risk\n\nNone.\n\n" +
          "## Same Mechanism Elsewhere\n\nGitHub observations remain an independent write path.\n";
      const writeCloseout = (claim: string) => {
        const body = closeout(claim);
        for (const root of [rootDir, deliveryRoot]) {
          const file = path.join(root, "harness", closeoutPath);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, body);
        }
      };
      writeCloseout("Initial delivery.");
      assert.equal((await cell.run({ kind: "doc-submit", paths: [closeoutPath] }, binding)).outcome, "applied");

      const startedAt = performance.now(),
        submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding),
        elapsedMs = performance.now() - startedAt;
      // Elapsed time is reported, not asserted: the gh stub leaving no marker is the proof that
      // submit made no external call, and a wall-clock bound only measured the runner's load.
      t.diagnostic(`task-submit elapsed ${elapsedMs.toFixed(1)}ms`);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      assert.equal(existsSync(invoked), false, "task submit must not invoke gh");

      const repeated = await cell.run({ kind: "task-submit", taskId, executionId }, binding),
        events = () =>
          makeTaskEventReader({ repoId, rootDir })
            .read()
            .events.filter((event) => event.type === "execution_submitted" && event.taskId === taskId);
      assert.equal(repeated.outcome, "applied", JSON.stringify(repeated));
      assert.equal(repeated.opId, submitted.opId);
      assert.equal(events().length, 1, "an identical retry must not append another submission event");
      assert.equal(events()[0]?.payload.execution.executionId, executionId);
      assert.equal(events()[0]?.payload.execution.submission?.commitSha, commitSha);
      assert.equal(existsSync(invoked), false, "a submit retry must not invoke gh");

      writeCloseout("Changed delivery.");
      const changed = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
      assert.equal(changed.outcome, "op_rejected", JSON.stringify(changed));
      assert.equal(changed.code, "invalid_transition", JSON.stringify(changed));
      assert.match(JSON.stringify(changed.next), /task submit task-submit-no-ci-read --amend/u);
      assert.equal(events().length, 1, "a changed bare retry must not append another submission event");
      assert.equal(existsSync(invoked), false, "a changed submit retry must not invoke gh");
    } finally {
      process.env.PATH = originalPath;
      await cell?.close();
      removeTempRepository(parent);
    }
  };

  case1 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-keycloak-hang-")),
      rootDir = path.join(parent, "repo"),
      keycloak = fakeKeycloak(),
      // dec_B0B79908FE04BBA7766035765B/CH1: only policy/evaluate remains on every warm read.
      hanging = createServer((request, response) => {
        void (async () => {
          let raw = "";
          for await (const chunk of request) raw += String(chunk);
          if (
            request.url?.endsWith("/policy/evaluate") &&
            request.headers.authorization === "Bearer stale-center-token"
          ) {
            response.writeHead(401).end();
            return;
          }
          if (request.url?.endsWith("/policy/evaluate") && hangPolicy) {
            hangingPolicies += 1;
            request.socket.once("close", () => {
              abortedPolicies += 1;
              policySocketClosedResolve?.();
            });
            return;
          }
          const answer = await keycloak.fetch(`http://127.0.0.1${request.url}`, {
            method: request.method,
            headers: request.headers as Record<string, string>,
            ...(raw ? { body: raw } : {}),
          });
          response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
        })().catch((error: unknown) => {
          response.writeHead(500).end(String(error));
        });
      });
    let hangPolicy = false,
      hangingPolicies = 0,
      abortedPolicies = 0,
      policySocketClosedResolve: (() => void) | undefined;
    const policySocketClosed = new Promise<void>((resolve) => {
      policySocketClosedResolve = resolve;
    });
    let centerToken = "stale-center-token";
    const rejectedTokens: string[] = [];
    let connections = 0;
    let closedConnections = 0;
    hanging.on("connection", (socket) => {
      connections += 1;
      socket.once("close", () => {
        closedConnections += 1;
      });
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const hangUrl = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`,
      authorized = withPolicyGroup(
        { actor: { principal: { personId: "person-keycloak-hang" }, executor: null }, source: "local" as const },
        "contributor",
      ),
      hungBinding = {
        ...authorized,
        identityAuthorization: {
          session: {
            ...authorized.identityAuthorization.session,
            url: hangUrl,
            accessToken: keycloak.account("person-keycloak-hang"),
          },
          center: async (rejectedAccessToken?: string) => {
            if (rejectedAccessToken !== undefined) {
              rejectedTokens.push(rejectedAccessToken);
              centerToken = "live-center-token";
            }
            return { ...(await authorized.identityAuthorization.center()), url: hangUrl, accessToken: centerToken };
          },
        },
      };
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      mkdirSync(rootDir);
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("keycloak-hang"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "keycloak-hang-center",
        // The worker revives center callbacks from the open input, not from the transported binding.
        authorizationCenter: hungBinding.identityAuthorization.center,
        now: () => "2026-09-11T02:00:00.000Z",
      });
      keycloak.permit("person-keycloak-hang", "keycloak-hang", ["task-create"]);
      const warm = await cell.run(
        { kind: "task-create", taskId: "keycloak-warm", title: "Warm identifiers" },
        hungBinding,
      );
      assert.equal(warm.outcome, "applied", JSON.stringify(warm));
      assert.deepEqual(
        rejectedTokens,
        ["stale-center-token"],
        "401 refresh crosses the real writer capability bridge once",
      );
      hangPolicy = true;
      const write = cell.run(
        { kind: "task-create", taskId: "keycloak-hang-write", title: "Hanging authorization" },
        hungBinding,
      );
      // The production timeout — the 10s abort inside the write queue — is what settles this receipt,
      // so awaiting it asserts the timeout behavior without racing a second clock against it.
      const receipt = await write;
      assert.ok(connections >= 1, "the authorization never reached the hanging Keycloak");
      assert.equal(hangingPolicies, 1, "the warm authorization must reach policy/evaluate");
      assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
      // The decision-covered Admin REST path preserves its infrastructure classification, but a
      // transport failure is the retryable identity-unavailable refusal, not a generic daemon error.
      assert.equal(receipt.code, "keycloak_unavailable", JSON.stringify(receipt));
      // Wait for this request's socket. A pooled warm-up connection may close first, so one event
      // loop turn after the receipt is not a reliable observation boundary.
      await policySocketClosed;
      assert.ok(closedConnections >= 1, "the Keycloak request was not aborted");
      assert.equal(abortedPolicies, 1, "the hung policy socket itself must close, not an idle warm-up socket");
      hangPolicy = false;
      keycloak.account("person-write-queue");
      keycloak.permit("person-write-queue", "keycloak-hang", ["task-create"]);
      const after = await cell.run(
        { kind: "task-create", taskId: "keycloak-after-hang", title: "After the timeout" },
        binding,
      );
      assert.equal(after.outcome, "applied", JSON.stringify(after));
    } finally {
      hanging.closeAllConnections();
      hanging.close();
      await cell?.close();
      removeTempRepository(parent);
    }
  };

  // dec_F01770FD0DCF72683B7C4C7A47: infrastructure authority alone is no acting user.
  case2 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-keycloak-admin-rejected-")),
      rootDir = path.join(parent, "repo"),
      rejected = createServer((_request, response) => {
        response.writeHead(401).end();
      });
    await new Promise<void>((resolve) => rejected.listen(0, "127.0.0.1", resolve));
    const centerUrl = `http://127.0.0.1:${(rejected.address() as AddressInfo).port}`,
      rejectedBinding = {
        actor: { principal: { personId: "person-keycloak-rejected" }, executor: null },
        source: "local" as const,
        identityAuthorization: {
          center: async () => ({
            url: centerUrl,
            realm: "harness",
            clientId: "harness-center",
            accessToken: "expired-center-token",
          }),
        },
      };
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      mkdirSync(rootDir);
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("keycloak-admin-rejected"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "keycloak-admin-rejected-center",
        authorizationCenter: rejectedBinding.identityAuthorization.center,
      });
      const receipt = await cell.run(
        { kind: "task-create", taskId: "keycloak-rejected", title: "Rejected authorization" },
        rejectedBinding,
      );
      assert.deepEqual(
        {
          outcome: receipt.outcome,
          code: receipt.code,
          state: cell.status().state,
          causeClass: cell.status().causeClass,
        },
        { outcome: "op_rejected", code: "authorization_denied", state: "attached", causeClass: null },
      );
    } finally {
      rejected.closeAllConnections();
      rejected.close();
      await cell?.close();
      removeTempRepository(parent);
    }
  };

  case3 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-credential-queue-")),
      rootDir = path.join(parent, "repo"),
      started = path.join(parent, "vault.started"),
      release = path.join(parent, "vault.release"),
      installation: RuntimeInstallationWitness = {
        installationId: "codex-credential-queue-installation",
        kindId: "codex",
        executablePath: "/opt/witnessed/codex-credential-queue",
        version: "1.0.0",
        observedAt: "2026-09-11T00:00:00.000Z",
      },
      // The native vault command is replaced by a process that never answers, like a keychain unlock dialog.
      vault = credentialPort(
        process.platform,
        (command, timeoutMs) =>
          runCredentialCommand(
            {
              ...command,
              file: process.execPath,
              args: [
                "-e",
                `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(started)}, "");` +
                  `setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(1); }, 50);`,
              ],
            },
            timeoutMs,
          ),
        300,
      ),
      instances = openRuntimeInstanceStore({
        userRoot: path.join(parent, "user"),
        discover: () => [installation],
        resolveCredential: vault.resolve,
      });
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      mkdirSync(rootDir);
      initRepo(rootDir);
      instances.create({
        schemaVersion: 2,
        instanceId: "codex-credential-queue",
        name: "Codex Credential Queue",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        permissionMode: "read-only",
        codex: {},
        auth: { mode: "api-key", credentialRef: "credential:v1:credential-queue" },
      });
      cell = await openRepoCell({
        repoId: workspaceId("credential-queue"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "credential-queue-center",
        now: () => "2026-09-11T02:00:00.000Z",
        runtimeDaemonRoute: {
          userRoot: path.join(parent, "daemon-user"),
          daemonId: "credential-queue",
          endpoint: path.join(parent, "daemon.sock"),
        },
        runtimeInstances: instances.listPublic,
        prepareRuntimeLaunch: instances.prepareLaunch,
        runtimeLaunch: () => {
          throw new Error("a runtime must not launch without its credential");
        },
      });
      const spawning = cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-credential-queue",
          cwd: { scope: "repo-root" },
          prompt: "Needs the unanswered credential",
          taskId: null,
          dispatchKey: "credential-queue-spawn",
        },
        binding,
      );
      const spawned = spawning.then(
        (receipt) => ({ receipt }),
        (error: unknown) => ({ error }),
      );
      await waitForArrival(() => (existsSync(started) ? true : null), watchFileArrival(started));
      // The write queues while the credential lookup is still unanswered: the injected lookup
      // timeout bounds the spawn, the failed spawn releases the queue, and the write settles
      // causally — whenever that happens — instead of inside a wall-clock window.
      const write = cell.run(
        { kind: "task-create", taskId: "credential-concurrent-write", title: "Concurrent write" },
        binding,
      );
      const settled = await spawned;
      assert.ok("error" in settled, JSON.stringify(settled));
      assert.equal((settled.error as { readonly code?: unknown }).code, "runtime_credential_unavailable");
      const accepted = await write;
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    } finally {
      writeFileSync(release, "");
      await cell?.close();
      removeTempRepository(parent);
    }
  };
  return { case0, case1, case2, case3 };
}
