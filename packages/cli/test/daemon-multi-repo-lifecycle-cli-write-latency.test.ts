// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveRelationId } from "@harness-anything/kernel";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { assertJavaScriptCli, buildCliDist } from "./cli-dist.fixture.mjs";
import {
  builtCli,
  median,
  register,
  residentCliFixture,
  run,
  runNoop,
  runText,
  trackLedgerReaders,
} from "./daemon-multi-repo-lifecycle-cli.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const resident = residentCliFixture();

test("real CLI files subtask-expansion packages under a work and reads the work back", async (t) => {
  const fixture = await resident.setup(t),
    ledgerReaders = trackLedgerReaders();
  t.after(() => removeTempRepository(fixture.root));
  try {
    assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
    await register(fixture.alpha, fixture.userRoot, fixture.repoId);
    const vertical = await run(fixture.alpha, fixture.userRoot, ["migrate", "vertical-declaration"]);
    assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));
    const catalog = JSON.parse(
      String((await run(fixture.alpha, fixture.userRoot, ["preset", "list"])).evidence),
    ) as Array<{
      id: string;
      validity: string;
    }>;
    assert.deepEqual(
      catalog
        .filter(({ id }) => ["create-work", "subtask-expansion"].includes(id))
        .map(({ id, validity }) => ({ id, validity })),
      [
        { id: "create-work", validity: "valid" },
        { id: "subtask-expansion", validity: "valid" },
      ],
    );
    const decisionProposal = await run(fixture.alpha, fixture.userRoot, [
        "decision",
        "propose",
        "--json-input",
        JSON.stringify({
          title: "CLI fixture work direction",
          question: "Should the work root record its accepted direction?",
          riskTier: "medium",
          urgency: "high",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Tie work to its accepted Decision" }],
          rejected: [{ id: "RJ1", text: "Leave work unlinked", whyNot: "The work goal loses its source" }],
          claims: [],
          fulfillments: [],
        }),
        "--body",
        "# CLI fixture work direction\n\n## Background\n\nThe fixture exercises work creation from an accepted direction.\n\n## Tradeoffs\n\nA relation makes the source inspectable.\n\n## Conclusion\n\nTie the work to the decision.\n",
      ]),
      decisionId = String((JSON.parse(String(decisionProposal.evidence)) as { decisionId: string }).decisionId);
    assert.equal(decisionProposal.outcome, "applied", JSON.stringify(decisionProposal));
    const acceptedDecision = await run(fixture.alpha, fixture.userRoot, [
      "decision",
      "accept",
      decisionId,
      "--rationale",
      "The fixture accepts this work direction.",
      "--judgment-only",
      "The fixture owner accepts this direction.",
    ]);
    assert.equal(acceptedDecision.outcome, "applied", JSON.stringify(acceptedDecision));
    const workPlan = realizedTaskPlan(
        "Parent",
        [
          "Mission",
          "Usage Questions",
          "Wave Decomposition",
          "Exit Criteria",
          "Entry Conditions",
          "Dependencies",
          "Decision-Derived Authorization",
          "PR/merge Operations",
          "Checkpoint",
          "Implementation Plan",
        ]
          .map(
            (heading) =>
              `## ${heading}\n\nThe fixture defines the accepted work scope and its observable completion evidence.`,
          )
          .join("\n\n"),
      ),
      planPath = path.join(fixture.alpha, "plans", "work.md");
    mkdirSync(path.dirname(planPath), { recursive: true });
    writeFileSync(planPath, workPlan);
    const work = await run(fixture.alpha, fixture.userRoot, [
      "work",
      "create",
      "--title",
      "Parent",
      "--decision",
      decisionId,
      "--plan-file",
      "plans/work.md",
    ]);
    assert.equal(work.outcome, "applied", JSON.stringify(work));
    const workId = String(work.taskId);
    // A new work root's receipt carries its title too, so the reader can recognize what was created.
    assert.match(
      String(work.summary),
      new RegExp(`work: ${workId} Parent \\(new work root; add tasks with --work ${workId}\\)`, "u"),
    );
    const decisionTask = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "create",
      "--title",
      "Decision follow-up",
      "--decision",
      decisionId,
    ]);
    assert.equal(decisionTask.outcome, "applied", JSON.stringify(decisionTask));
    assert.equal(decisionTask.next, undefined, "a linked task does not need the decision reminder");
    const decisionTaskId = String(decisionTask.taskId);
    const decisionRelationId = deriveRelationId({
        source: `task/${decisionTaskId}`,
        target: `decision/${decisionId}/CH1`,
        type: "implements",
        direction: "directed",
      }),
      decisionRelation = ledgerReaders
        .open(fixture.alpha, fixture.repoId)
        .read()
        .events.find((event) => event.schema === "relation-event/v1" && event.relationId === decisionRelationId);
    assert.equal(decisionRelation?.schema, "relation-event/v1");
    if (decisionRelation?.schema === "relation-event/v1")
      assert.deepEqual(
        { source: decisionRelation.payload.relation.source, target: decisionRelation.payload.relation.target },
        { source: `task/${decisionTaskId}`, target: `decision/${decisionId}/CH1` },
      );
    const child = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "create",
      "--id",
      "task-child",
      "--admin",
      "--title",
      "Child",
      "--preset",
      "subtask-expansion",
      "--work",
      workId,
    ]);
    assert.equal(child.outcome, "applied", JSON.stringify(child));
    assert.match(String(child.summary), new RegExp(`work: ${workId} Parent`, "u"));
    const standalone = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "create",
      "--id",
      "task-standalone",
      "--admin",
      "--title",
      "Standalone",
    ]);
    assert.equal(standalone.outcome, "applied", JSON.stringify(standalone));
    assert.match(
      String(standalone.summary),
      new RegExp(
        `work: none \\(standalone task\\)\\ncandidate works:\\n- ${workId} Parent: ha task move task-standalone --parent ${workId}\\nnext: ha work list`,
        "u",
      ),
    );
    const childEvent = ledgerReaders
      .open(fixture.alpha, fixture.repoId)
      .read()
      .events.find((event) => event.schema === "task-bootstrap-event/v1" && event.taskId === "task-child");
    assert.equal(
      childEvent?.schema === "task-bootstrap-event/v1" ? childEvent.payload.task.metadata.parentTaskId : null,
      workId,
    );
    const children = JSON.parse(
      String((await run(fixture.alpha, fixture.userRoot, ["task", "list", "--parent", workId])).evidence),
    ) as { rows: Array<{ taskId: string; workspacePackagePath?: string; ledgerPackagePath?: string }> };
    assert.deepEqual(
      children.rows.map(({ taskId }) => taskId),
      ["task-child"],
    );
    // The CLI prints the workspace spelling and keeps the ledger key beside it: a row path pastes
    // back into a path flag from the same repository root.
    const childRow = children.rows[0]!;
    assert.match(String(childRow.workspacePackagePath), /^harness\/tasks\//u, JSON.stringify(childRow));
    assert.equal(childRow.workspacePackagePath, `harness/${String(childRow.ledgerPackagePath)}`);
    const works = JSON.parse(String((await run(fixture.alpha, fixture.userRoot, ["work", "list"])).evidence)) as {
        rows: Array<{ taskId: string; root: string; taskCount: number }>;
      },
      shown = JSON.parse(String((await run(fixture.alpha, fixture.userRoot, ["work", "show", workId])).evidence)) as {
        root: { taskId: string };
        openTasks: Array<{ taskId: string }>;
      };
    assert.deepEqual(
      works.rows.map(({ taskId, root, taskCount }) => ({ taskId, root, taskCount })),
      [{ taskId: workId, root: "declared", taskCount: 1 }],
    );
    assert.equal(shown.root.taskId, workId);
    assert.deepEqual(
      shown.openTasks.map(({ taskId }) => taskId),
      ["task-child"],
    );
    // Help is a local static contract and must not issue live work-list requests.
    const listText = await runText(fixture.alpha, fixture.userRoot, ["work", "list"]);
    assert.match(listText, new RegExp(`^works:\\n${workId}\\tParent\\t`, "u"));
    const help = await runText(fixture.alpha, fixture.userRoot, ["task", "create", "--help"]);
    assert.match(
      help,
      /如果这个 task 落实一项方向性裁决（改方案、定预算、定模型、定入口），先立 decision 再关联；评审意见拆出的后续任务可以不关联。/u,
    );
    assert.doesNotMatch(help, /Active works \(/u);
    assert.match(help, /\[--work <work>\]/u);
    assert.match(help, /--work <id> files it under that work/u);
    assert.match(help, /ha work create --title <name> --decision <id>/u);
  } finally {
    await resident.release(fixture.root);
    await ledgerReaders.drain();
    removeTempRepository(fixture.root);
  }
});

test("resident daemon CLI write p50 includes process startup through parsed receipt", async (t) => {
  const fixture = await resident.setup(t);
  t.after(() => removeTempRepository(fixture.root));
  try {
    buildCliDist();
    await t.test("compiled CLI help loads no TypeScript and matches source", () => assertJavaScriptCli(builtCli));
    assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"], builtCli)).ok, true);
    await register(fixture.alpha, fixture.userRoot, fixture.repoId, builtCli);
    // Warm two short rounds before measuring. GitHub's runner has a cold page/cache
    // penalty that is absent on the developer machine; one measured sample reached
    // 357ms while load stayed at 0.33. Warmup absorbs that one-time penalty, while
    // measured rounds still alternate arm order and use medians so a scheduler pause
    // affects one sample, not a verdict. The baseline is the same compiled CLI's
    // no-op help path: it includes process startup, static module loading, and argument
    // handling, while returning before a daemon request or a persisted write.
    const warmupRounds = 2,
      rounds = 5,
      samplesPerRound = 3,
      cliSamples: number[] = [],
      noopSamples: number[] = [],
      ratios: number[] = [],
      loadSamples: number[] = [];
    for (let warmup = 0; warmup < warmupRounds; warmup += 1) {
      for (let sample = 0; sample < samplesPerRound; sample += 1) {
        const id = warmup * samplesPerRound + sample;
        const first = (warmup + sample) % 2 === 0;
        const warmCli = async (): Promise<void> => {
          const receipt = await run(
            fixture.alpha,
            fixture.userRoot,
            ["task", "create", "--id", `task-latency-warmup-${id}`, "--admin", "--title", `Latency warmup ${id}`],
            builtCli,
          );
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        };
        const warmNoop = (): void => {
          assert.equal(runNoop(fixture.alpha, fixture.userRoot, builtCli).status, 0);
        };
        if (first) {
          await warmCli();
          warmNoop();
        } else {
          warmNoop();
          await warmCli();
        }
      }
    }
    for (let round = 0; round < rounds; round += 1) {
      const cliRound: number[] = [],
        noopRound: number[] = [];
      for (let sample = 0; sample < samplesPerRound; sample += 1) {
        const index = round * samplesPerRound + sample;
        const measureCli = async (): Promise<void> => {
          const started = performance.now();
          const receipt = await run(
            fixture.alpha,
            fixture.userRoot,
            ["task", "create", "--id", `task-latency-${index}`, "--admin", "--title", `Latency ${index}`],
            builtCli,
          );
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
          const elapsed = performance.now() - started;
          cliSamples.push(elapsed);
          cliRound.push(elapsed);
        };
        const measureNoop = (): void => {
          const started = performance.now();
          assert.equal(runNoop(fixture.alpha, fixture.userRoot, builtCli).status, 0);
          const elapsed = performance.now() - started;
          noopSamples.push(elapsed);
          noopRound.push(elapsed);
        };
        if ((round + sample) % 2 === 0) {
          await measureCli();
          measureNoop();
        } else {
          measureNoop();
          await measureCli();
        }
      }
      ratios.push(median(cliRound) / median(noopRound));
      loadSamples.push(loadavg()[0] / availableParallelism());
    }
    const p50 = median(cliSamples),
      noopP50 = median(noopSamples),
      startupRatio = median(ratios);
    const orderedRatios = [...ratios].sort((left, right) => left - right);
    t.diagnostic(
      `latency-window=before-cli-process-spawn-through-exit-and-parsed-receipt samples=${cliSamples.length} p50=${p50.toFixed(3)}ms min=${Math.min(...cliSamples).toFixed(3)}ms max=${Math.max(...cliSamples).toFixed(3)}ms`,
    );
    t.diagnostic(
      `latency-baseline=compiled-cli-help-noop samples=${noopSamples.length} p50=${noopP50.toFixed(3)}ms min=${Math.min(...noopSamples).toFixed(3)}ms max=${Math.max(...noopSamples).toFixed(3)}ms`,
    );
    t.diagnostic(
      `latency-ratio=paired-round-cli-write-over-cli-help-noop warmup-rounds=${warmupRounds} rounds=${ratios.length} samples-per-round=${samplesPerRound} p50=${startupRatio.toFixed(3)}x min=${orderedRatios[0]!.toFixed(3)}x max=${orderedRatios.at(-1)!.toFixed(3)}x load1-per-parallelism=${loadSamples.map((value) => value.toFixed(2)).join(",")}`,
    );
    t.diagnostic(`latency-round-ratios=${ratios.map((value) => value.toFixed(3)).join(",")}`);
  } finally {
    await resident.release(fixture.root);
    removeTempRepository(fixture.root);
  }
});
