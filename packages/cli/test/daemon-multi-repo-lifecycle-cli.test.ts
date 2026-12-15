// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { requestLocalDaemonJsonRpc } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { daemonStoppedMarkerPath } from "@harness-anything/daemon/internal/client/daemon-autostart";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { readDaemonPid } from "@harness-anything/daemon/internal/runtime";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import {
  git,
  register,
  run,
  runMaybe,
  settleFollower,
  setup,
  stop,
  trackLedgerReaders,
  builtCli,
  median,
  residentCliFixture,
  runNoop,
  runText,
} from "./daemon-multi-repo-lifecycle-cli.fixtures.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { availableParallelism, loadavg } from "node:os";
import { deriveRelationId, actionDeclarations } from "@harness-anything/kernel";
import { assertJavaScriptCli, buildCliDist } from "./cli-dist.fixture.mjs";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { serializeFleetAction } from "../src/daemon/fleet-payload-serializer.ts";
import type { DaemonHost } from "@harness-anything/daemon/internal/daemon-host";
import { fleetNodeClaimFixture, localAuthFixture } from "../../daemon/test/fleet-node-claim.fixtures.ts";
import { fleetEdgeHostFixture } from "../../daemon/test/fleet-edge-host.fixture.ts";
import { waitForFleetReplicaReady, waitForFleetReplicaRevision } from "../../daemon/test/replica-catch-up.fixture.ts";
import { registerFixtureRuntimeInstance } from "../../daemon/test/repo-settings.fixture.ts";

test("daemon stop requires a mounted root unless --daemon-id is explicit", async (t) => {
  const fixture = await setup(t);
  t.after(() => removeTempRepository(fixture.root));
  try {
    assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
    await register(fixture.alpha, fixture.userRoot, "alpha");
    const pid = readDaemonPid(fixture.userRoot, "default"),
      socket = localUserDaemonEndpoint(fixture.userRoot, "default"),
      marker = daemonStoppedMarkerPath(fixture.userRoot, "default");
    assert.ok(pid, "the fixture daemon must publish its pid");

    for (const extra of [[], ["--force"]]) {
      const refused = await runMaybe(fixture.beta, fixture.userRoot, ["daemon", "stop", ...extra]);
      assert.equal(refused.status, 1);
      assert.equal(refused.receipt.code, "workspace_not_registered", JSON.stringify(refused.receipt));
      assert.equal(readDaemonPid(fixture.userRoot, "default"), pid, "refusal must preserve daemon ownership");
      assert.equal(existsSync(socket), true, "refusal must preserve the daemon socket");
      assert.equal(existsSync(marker), false, "refusal must not write the stopped marker");
    }

    const inherited = await runCliInProcessWithOptions({
      argv: ["--root", fixture.beta, "--json", "daemon", "stop"],
      env: {
        ...process.env,
        HOME: path.join(fixture.beta, ".home"),
        GIT_CONFIG_GLOBAL: "/dev/null",
        HARNESS_DAEMON_USER_ROOT: fixture.userRoot,
        HARNESS_DAEMON_ID: "default",
      },
      replaceEnv: true,
    });
    assert.equal(inherited.status, 1);
    assert.equal(JSON.parse(inherited.stdout).code, "workspace_not_registered");
    assert.equal(readDaemonPid(fixture.userRoot, "default"), pid, "an inherited daemon id is not explicit intent");
    assert.equal(existsSync(marker), false, "an inherited daemon id must not write the stopped marker");

    const explicit = await run(fixture.beta, fixture.userRoot, ["daemon", "stop", "--daemon-id", "default"]);
    assert.equal(explicit.ok, true, JSON.stringify(explicit));
    assert.equal(existsSync(marker), true, "an explicit daemon target remains stoppable from another root");

    assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
    const attached = await run(fixture.alpha, fixture.userRoot, ["daemon", "stop"]);
    assert.equal(attached.ok, true, JSON.stringify(attached));
  } finally {
    await stop(fixture.alpha, fixture.userRoot);
    removeTempRepository(fixture.root);
  }
});

test("real CLI reaches one resident multi-workspace daemon and accepts in SQLite before Git follower verification", async (t) => {
  const fixture = await setup(t),
    ledgerReaders = trackLedgerReaders();
  t.after(() => removeTempRepository(fixture.root));
  try {
    const noDaemon = await runMaybe(fixture.alpha, fixture.userRoot, [
      "daemon",
      "repo",
      "register",
      "--repo-id",
      "alpha",
      "--root",
      fixture.alpha,
      "--no-link",
    ]);
    assert.notEqual(noDaemon.status, 0);
    assert.equal((noDaemon.receipt.error as { code?: string }).code, "daemon_unavailable");
    assert.equal(existsSync(path.join(fixture.userRoot, "registry.json")), false);
    assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
    await register(fixture.alpha, fixture.userRoot, "alpha");
    await register(fixture.beta, fixture.userRoot, "beta");
    const alphaPreview = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "create",
      "--id",
      "task-alpha",
      "--admin",
      "--title",
      "Alpha",
      "--dry-run",
    ]);
    assert.equal(alphaPreview.dryRun, true);
    assert.equal(alphaPreview.workspacePackagePath, "harness/tasks/task-alpha-alpha");
    assert.equal(alphaPreview.ledgerPackagePath, "tasks/task-alpha-alpha");
    assert.equal(existsSync(path.join(fixture.alpha, "harness/tasks/task-alpha-alpha")), false);
    // A low-risk create selects the short profile automatically when the preset declares it.
    const lowRisk = async (extra: readonly string[]) =>
      String(
        (
          await run(fixture.alpha, fixture.userRoot, [
            "task",
            "create",
            "--id",
            "task-low",
            "--admin",
            "--title",
            "Low",
            "--risk-tier",
            "low",
            "--dry-run",
            ...extra,
          ])
        ).summary,
      );
    assert.match(await lowRisk([]), /would create task task-low/u);
    assert.match(await lowRisk(["--preset", "decision-conformance"]), /would create task task-low/u);
    await assert.rejects(() =>
      run(fixture.alpha, fixture.userRoot, [
        "task",
        "create",
        "--id",
        "task-low",
        "--admin",
        "--title",
        "Low",
        "--risk-tier",
        "low",
        "--profile",
        "lightweight",
      ]),
    );
    const textPreview = await runCliInProcessWithOptions({
      argv: [
        "--root",
        fixture.alpha,
        "task",
        "create",
        "--id",
        "task-alpha",
        "--admin",
        "--title",
        "Alpha",
        "--dry-run",
      ],
      env: {
        ...process.env,
        HOME: path.join(fixture.alpha, ".home"),
        GIT_CONFIG_GLOBAL: "/dev/null",
        HARNESS_DAEMON_USER_ROOT: fixture.userRoot,
      },
      replaceEnv: true,
    });
    assert.equal(textPreview.status, 0, textPreview.stderr);
    assert.equal(
      textPreview.stdout.trim(),
      [
        "would create task task-alpha at harness/tasks/task-alpha-alpha",
        // The preview says where the create would land: standalone here, so it names the works list.
        "work: none (standalone task)",
        "next: ha work list",
        "preset: standard-task/baseline",
        "outputShape: repository-diff",
        "completionGates: []",
        "contract: repository-diff requires a committable public-repository diff and real CI. " +
          "For a task-package-only report or decision, use a task-package-artifact preset (architecture-rot-audit, code-impact-analysis, docs-task, lifecycle-blackbox-acceptance, subtask-expansion).",
        "next: remove --dry-run to publish this exact resolved scaffold",
        "plan: ha task create --plan-file <markdown> lands the plan in the same create write; or hand-edit " +
          "harness/tasks/task-alpha-alpha/task_plan.md; keep the preset's required section headings for task start, but reorder or add sections freely — only machine-managed frontmatter is frozen",
        "artifacts: persist supplementary context, research notes, design drafts, worker prompts, and review " +
          "evidence under harness/tasks/task-alpha-alpha/artifacts/; consider landing any extra information or " +
          "background materials here beyond task_plan.md",
        "ledger: INDEX.md and closeout.md are coordinator-managed; update them through ha doc sync",
        "next: 如果这个 task 落实一项方向性裁决（改方案、定预算、定模型、定入口），先立 decision 再关联；评审意见拆出的后续任务可以不关联。",
      ].join("\n"),
    );
    const alpha = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "create",
      "--id",
      "task-alpha",
      "--admin",
      "--title",
      "Alpha",
    ]);
    const beta = await run(fixture.beta, fixture.userRoot, [
      "task",
      "create",
      "--id",
      "task-beta",
      "--admin",
      "--title",
      "Beta",
    ]);
    assert.equal(alpha.outcome, "applied", JSON.stringify(alpha));
    assert.equal(beta.outcome, "applied", JSON.stringify(beta));
    // A standalone task's receipt lists current work candidates when any exist.
    assert.equal(
      alpha.summary,
      "created task task-alpha at harness/tasks/task-alpha-alpha\nwork: none (standalone task)\nnext: ha work list",
    );
    await settleFollower(fixture.alpha, fixture.userRoot, alpha);
    const alphaPlan = `${String(alpha.workspacePackagePath)}/task_plan.md`;
    writeFileSync(path.join(fixture.alpha, alphaPlan), realizedTaskPlan("Alpha"));
    assert.equal(
      (await run(fixture.alpha, fixture.userRoot, ["doc", "sync", "--submit", "--path", alphaPlan])).outcome,
      "applied",
    );
    const factRecord = await run(fixture.alpha, fixture.userRoot, [
      "fact",
      "record",
      "--task",
      "task-alpha",
      "--statement",
      "Canonical Fact from CLI",
      "--source",
      "integration",
    ]);
    assert.equal(factRecord.outcome, "applied", JSON.stringify(factRecord));
    assert.match(
      String((await settleFollower(fixture.alpha, fixture.userRoot, factRecord)).commitSha),
      /^[0-9a-f]{40}$/u,
    );
    assert.ok(factRecord.cut);
    const fact = JSON.parse(String(factRecord.evidence)) as {
      factId: string;
      state: string;
    };
    assert.equal(fact.state, "standing");
    const factShow = JSON.parse(
      String((await run(fixture.alpha, fixture.userRoot, ["fact", "show", "--id", fact.factId])).evidence),
    ) as { fact: { statement: string } };
    assert.equal(factShow.fact.statement, "Canonical Fact from CLI");
    const decisionPacket = JSON.stringify({
        title: "Canonical Decision from CLI",
        question: "Should the real CLI own this Decision?",
        riskTier: "medium",
        urgency: "medium",
        vertical: "default",
        preset: "default",
        decisionClass: "ordinary",
        appliesTo: { modules: ["kernel"], productLines: [] },
        chosen: [{ id: "CH1", text: "Use events" }],
        rejected: [{ id: "RJ1", text: "Use files", whyNot: "Not canonical" }],
        claims: [],
        fulfillments: [],
      }),
      decisionPropose = await run(fixture.alpha, fixture.userRoot, [
        "decision",
        "propose",
        "--json-input",
        decisionPacket,
        "--body",
        "\n# Canonical Decision from CLI\n\n## 背景\n\nThe real CLI must exercise the decision lifecycle.\n\n" +
          "## 权衡\n\nUse the event-backed path instead of direct document writes.\n\n" +
          "## 结论\n\nUse the event-backed lifecycle selected by this fixture.\n",
      ]);
    assert.equal(decisionPropose.outcome, "applied", JSON.stringify(decisionPropose));
    const decision = JSON.parse(String(decisionPropose.evidence)) as {
        decisionId: string;
        state: string;
      },
      decisionPath = `decisions/decision-${decision.decisionId}/decision.md`;
    assert.equal(decision.state, "proposed");
    assert.equal(decisionPropose.path, decisionPath);
    assert.match(
      String((await settleFollower(fixture.alpha, fixture.userRoot, decisionPropose)).commitSha),
      /^[0-9a-f]{40}$/u,
    );
    assert.ok(decisionPropose.cut);
    assert.match(String(decisionPropose.documentSha256), /^[0-9a-f]{64}$/u);
    const scaffoldPattern = new RegExp(
      "^---\\nschema: decision-package/v1[\\s\\S]*\\nstate: proposed[\\s\\S]*\\n---\\n\\n" +
        "# Canonical Decision from CLI\\n\\n## 背景\\n\\nThe real CLI must exercise the decision lifecycle.\\n\\n" +
        "## 权衡\\n\\nUse the event-backed path instead of direct document writes.\\n\\n" +
        "## 结论\\n\\nUse the event-backed lifecycle selected by this fixture.\\n\\n" +
        "<!-- harness:relation-neighborhood:start -->\\n## 关联图谱 \\(Causal Graph\\)\\n\\n- none\\n\\n\\n" +
        "<!-- harness:relation-neighborhood:end -->\\n$",
      "u",
    );
    assert.match(readFileSync(path.join(fixture.alpha, "harness", decisionPath), "utf8"), scaffoldPattern);
    const decisionFile = path.join(fixture.alpha, "harness", decisionPath),
      decisionBody = readFileSync(decisionFile, "utf8"),
      bodyStart = decisionBody.indexOf("\n# Canonical Decision from CLI");
    assert.notEqual(bodyStart, -1);
    writeFileSync(
      decisionFile,
      decisionBody.slice(0, bodyStart) +
        "\n\n# Canonical Decision from CLI\n\n" +
        "## 背景\n\nThe real CLI must exercise the decision lifecycle.\n\n" +
        "## 权衡\n\nUse the event-backed path instead of direct document writes.\n\n" +
        "## 结论\n\nUse the event-backed lifecycle selected by this fixture.\n",
    );
    assert.equal(
      (await run(fixture.alpha, fixture.userRoot, ["doc", "sync", "--submit", "--path", `harness/${decisionPath}`]))
        .outcome,
      "applied",
    );
    const decisionValidation = JSON.parse(
      String((await run(fixture.alpha, fixture.userRoot, ["decision", "validate", decision.decisionId])).evidence),
    ) as { rows: readonly { readonly path: string }[] };
    assert.equal(decisionValidation.rows[0]?.path, `harness/${decisionPath}`);
    const rematerializePreview = await run(fixture.alpha, fixture.userRoot, [
      "decision",
      "rematerialize",
      "--id",
      decision.decisionId,
      "--dry-run",
    ]);
    assert.equal(rematerializePreview.outcome, "pending", JSON.stringify(rematerializePreview));
    const rematerializeReport = JSON.parse(String(rematerializePreview.evidence)) as {
      mode: string;
      targets: readonly {
        entityRef: string;
        paths: readonly string[];
        changedPaths: readonly string[];
        unchangedPaths: readonly string[];
        conflictPaths: readonly string[];
      }[];
    };
    assert.equal(rematerializeReport.mode, "preview");
    assert.equal(rematerializeReport.targets[0]?.entityRef, `decision/${decision.decisionId}`);
    for (const path of rematerializeReport.targets.flatMap((target) => [
      ...target.paths,
      ...target.changedPaths,
      ...target.unchangedPaths,
      ...target.conflictPaths,
    ]))
      assert.match(path, /^harness\/decisions\//u, `rematerialize receipt path ${path}`);
    const beforeAccepted = ledgerReaders.open(fixture.alpha, "alpha").readHead()!.revision;
    const acceptedDecision = await run(fixture.alpha, fixture.userRoot, [
      "decision",
      "accept",
      decision.decisionId,
      "--rationale",
      "CEO approval",
      "--judgment-only",
      "CEO explicitly judges without evidence",
    ]);
    assert.equal(acceptedDecision.outcome, "applied");
    assert.match(String(acceptedDecision.consentId), /^djc_[0-9a-f]{26}$/u);
    assert.equal(ledgerReaders.open(fixture.alpha, "alpha").readHead()?.revision, beforeAccepted + 1);
    const decisionList = JSON.parse(
      String(
        (await run(fixture.alpha, fixture.userRoot, ["decision", "list", "--search", "Canonical Decision"])).evidence,
      ),
    ) as { decisions: readonly { decisionId: string }[] };
    assert.deepEqual(
      decisionList.decisions.map((row) => row.decisionId),
      [decision.decisionId],
    );
    assert.deepEqual(
      (
        JSON.parse(
          String(
            (await run(fixture.alpha, fixture.userRoot, ["decision", "list", "--search", "Uncanonical"])).evidence,
          ),
        ) as { decisions: readonly { decisionId: string }[] }
      ).decisions,
      [],
    );
    const decisionShow = JSON.parse(
      String((await run(fixture.alpha, fixture.userRoot, ["decision", "show", decision.decisionId])).evidence),
    ) as { decision: { decisionId: string; body: unknown } };
    assert.equal(decisionShow.decision.decisionId, decision.decisionId);
    assert.equal(decisionShow.decision.body, null);
    const reckon = await run(fixture.alpha, fixture.userRoot, [
      "decision",
      "reckon",
      decision.decisionId,
      "--task",
      "task-alpha",
    ]);
    assert.equal(reckon.outcome, "applied", JSON.stringify(reckon));
    const reckonFact = JSON.parse(String(reckon.evidence)) as {
      evidenceSource: string;
      statement: string;
    };
    assert.match(reckonFact.evidenceSource, new RegExp(`^decision/${decision.decisionId}@\\d+$`, "u"));
    assert.match(reckonFact.statement, /no load-bearing claims/u);
    const canonicalEvents = ledgerReaders.open(fixture.alpha, "alpha").read().events;
    assert.equal(
      canonicalEvents.some((event) => event.schema === "decision-event/v1" && event.decisionId === decision.decisionId),
      true,
    );
    assert.equal(
      canonicalEvents.some(
        (event) => event.schema === "fact-event/v1" && event.payload.evidenceSource === reckonFact.evidenceSource,
      ),
      true,
    );
    assert.match(
      String((await run(fixture.alpha, fixture.userRoot, ["task", "show", "task-alpha"])).evidence),
      /Alpha/u,
    );
    const started = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "start",
      "task-alpha",
      "--execution-id",
      "exec-doc",
    ]);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    // The caller reads the workspace spelling in both the path list and the semicolon evidence.
    assert.deepEqual(
      [...(started.changedPaths as readonly string[])].sort(),
      [
        `${String(alpha.workspacePackagePath)}/INDEX.md`,
        `${String(alpha.workspacePackagePath)}/executions/exec-doc.md`,
      ].sort(),
    );
    assert.equal(
      started.evidence,
      "event-object:" +
        `${String(started.opId)};files:harness/tasks/task-alpha-alpha/INDEX.md,` +
        "harness/tasks/task-alpha-alpha/executions/exec-doc.md",
    );
    // The event store keeps the authored key the projection indexes by.
    const startedEvent = ledgerReaders.open(fixture.alpha, "alpha").readEvent(String(started.opId));
    assert.deepEqual(
      [...(startedEvent?.payload.documentClaims?.map((claim) => claim.path) ?? [])].sort(),
      ["tasks/task-alpha-alpha/INDEX.md", "tasks/task-alpha-alpha/executions/exec-doc.md"].sort(),
    );
    writeFileSync(path.join(fixture.alpha, "cli-artifact.md"), "# CLI artifact\n");
    const artifact = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "artifact",
      "add",
      "task-alpha",
      "--source",
      "cli-artifact.md",
      "--destination",
      "artifacts/evidence/cli.md",
    ]);
    assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
    assert.equal(artifact.destination, "harness/tasks/task-alpha-alpha/artifacts/evidence/cli.md");
    assert.equal(Object.hasOwn(artifact, "pathCoordinate"), false);
    const artifactEvent = ledgerReaders.open(fixture.alpha, "alpha").readEvent(String(artifact.opId));
    assert.deepEqual(
      artifactEvent?.schema === "doc-event/v1" ? artifactEvent.payload.changes.map((change) => change.path) : undefined,
      ["tasks/task-alpha-alpha/artifacts/evidence/cli.md"],
    );
    await settleFollower(fixture.alpha, fixture.userRoot, artifact);
    assert.equal(readFileSync(path.join(fixture.alpha, String(artifact.destination)), "utf8"), "# CLI artifact\n");
    const progress = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "progress",
      "append",
      "task-alpha",
      "--text",
      "CLI progress is canonical.",
      "--evidence",
      "test:reports/cli.txt:passed",
    ]);
    assert.equal(progress.progressPath, "harness/tasks/task-alpha-alpha/progress.md");
    assert.equal(progress.summary, "appended progress for task-alpha at harness/tasks/task-alpha-alpha/progress.md");
    assert.match(
      String((await settleFollower(fixture.alpha, fixture.userRoot, progress)).commitSha),
      /^[0-9a-f]{40}$/u,
    );
    assert.ok(progress.cut);
    assert.match(String(progress.evidence), /file:harness\/tasks\/task-alpha-alpha\/progress\.md/u);
    assert.match(
      readFileSync(path.join(fixture.alpha, "harness/tasks/task-alpha-alpha/progress.md"), "utf8"),
      /CLI progress is canonical\..*Evidence: test:reports\/cli\.txt:passed/su,
    );
    const docPath = "harness/tasks/task-alpha-alpha/notes.md",
      docBody = "# CLI canonical document\n",
      authored = path.join(fixture.alpha, docPath);
    mkdirSync(path.dirname(authored), { recursive: true });
    writeFileSync(authored, docBody);
    assert.equal((await run(fixture.alpha, fixture.userRoot, ["doc", "status", "--path", docPath])).outcome, "applied");
    const reader = ledgerReaders.open(fixture.alpha, "alpha");
    const beforeFlush = reader.read().events.filter((event) => event.type === "documents_written");
    const flushTrigger = await run(fixture.alpha, fixture.userRoot, [
      "task",
      "progress",
      "append",
      "task-alpha",
      "--text",
      "Flush with unsubmitted prose present.",
    ]);
    await settleFollower(fixture.alpha, fixture.userRoot, flushTrigger);
    const afterFlushStatus = await run(fixture.alpha, fixture.userRoot, ["doc", "status", "--path", docPath]);
    assert.match(String(afterFlushStatus.evidence), /"state":"eligible"/u);
    assert.deepEqual(
      reader.read().events.filter((event) => event.type === "documents_written"),
      beforeFlush,
    );
    const notesSubmit = await run(fixture.alpha, fixture.userRoot, ["doc", "sync", "--submit", "--path", docPath]);
    assert.equal(notesSubmit.outcome, "applied", JSON.stringify(notesSubmit));
    assert.equal((await run(fixture.alpha, fixture.userRoot, ["doc", "show", "--path", docPath])).evidence, docBody);
    const cleanSubmit = await runMaybe(fixture.alpha, fixture.userRoot, ["doc", "sync", "--submit", "--path", docPath]);
    assert.equal(cleanSubmit.status, 0, cleanSubmit.stderr);
    assert.equal(cleanSubmit.receipt.ok, true, JSON.stringify(cleanSubmit.receipt));
    assert.equal(cleanSubmit.receipt.outcome, "no_changes", JSON.stringify(cleanSubmit.receipt));
    assert.equal(cleanSubmit.receipt.code, "no_changes");
    const invalidSubmit = await runMaybe(fixture.alpha, fixture.userRoot, [
      "doc",
      "sync",
      "--submit",
      "--path",
      "harness/context/missing.md",
    ]);
    assert.equal(invalidSubmit.status, 1, JSON.stringify(invalidSubmit.receipt));
    assert.equal(invalidSubmit.receipt.ok, false, JSON.stringify(invalidSubmit.receipt));
    assert.equal(invalidSubmit.receipt.outcome, "op_rejected");
    assert.equal(invalidSubmit.receipt.code, "document_not_found");
    const blockedPath = "harness/context/other-session.md",
      eligiblePath = "harness/context/this-session.md",
      blockedFile = path.join(fixture.alpha, blockedPath);
    mkdirSync(path.dirname(blockedFile), { recursive: true });
    const stableMachineDocument = "---\nschema: stable\n---\n# Stable\n";
    writeFileSync(blockedFile, stableMachineDocument);
    const stableSubmit = await run(fixture.alpha, fixture.userRoot, ["doc", "sync", "--submit", "--path", blockedPath]);
    assert.equal(stableSubmit.outcome, "applied", JSON.stringify(stableSubmit));
    await settleFollower(fixture.alpha, fixture.userRoot, stableSubmit);
    writeFileSync(blockedFile, "---\nschema: changed\n---\n# Stable\n");
    writeFileSync(path.join(fixture.alpha, eligiblePath), "# Eligible\n");
    const partial = await runMaybe(fixture.alpha, fixture.userRoot, [
      "doc",
      "sync",
      "--submit",
      "--path",
      eligiblePath,
      "--path",
      blockedPath,
    ]);
    assert.equal(partial.status, 0, partial.stderr);
    assert.equal(partial.receipt.outcome, "applied", JSON.stringify(partial.receipt));
    assert.match(
      String(partial.receipt.summary),
      /doc-submit: applied[\s\S]*blocked \(not submitted; owning task and required route shown\):[\s\S]*context\/other-session\.md\tblocked\ttask=-\trequiredRoute=typed-machine-writer\tmachine region changed/u,
    );
    assert.equal(
      (await run(fixture.alpha, fixture.userRoot, ["doc", "show", "--path", eligiblePath])).evidence,
      "# Eligible\n",
    );
    assert.equal(
      (await run(fixture.alpha, fixture.userRoot, ["doc", "show", "--path", blockedPath])).evidence,
      stableMachineDocument,
    );
    const spoof = await requestLocalDaemonJsonRpc(
      fixture.alpha,
      "repo.task.create",
      {
        repo: { repoId: "alpha" },
        payload: {
          taskId: "task-spoof",
          title: "Spoof",
          actor: { principal: { personId: "attacker" } },
        },
      },
      100,
      { userRoot: fixture.userRoot },
    );
    assert.equal(spoof.ok, false);
    assert.equal((spoof.error as { code?: string }).code, "unknown_field");
    const logicalRevisions = new Map([
      [fixture.alpha, ledgerReaders.open(fixture.alpha, "alpha").read().revision],
      [fixture.beta, ledgerReaders.open(fixture.beta, "beta").read().revision],
    ]);
    await stop(fixture.alpha, fixture.userRoot); // Drain the event-derived follower before independent Git read-back.
    for (const root of [fixture.alpha, fixture.beta]) {
      const manifest = JSON.parse(git(root, "show", "HEAD:harness/events/segments/manifest.json")) as {
        schema: string;
        generation: number;
        cut: { revision: number };
      };
      assert.equal(manifest.schema, "sqlite-ledger-segment-manifest/v1");
      assert.equal(manifest.generation, 3);
      assert.equal(manifest.cut.revision, logicalRevisions.get(root));
      assert.equal(
        git(root, "ls-tree", "-r", "--name-only", "HEAD", "harness/events").trim(),
        "harness/events/segments/manifest.json",
      );
      assert.equal(existsSync(defaultLifecycleTaskProjectionPath(root)), true);
      assert.equal(existsSync(path.join(root, ".harness/write-journal")), false);
    }
    assert.equal(
      ledgerReaders
        .open(fixture.alpha, "alpha")
        .read()
        .events.some((event) => event.schema === "fact-event/v1"),
      true,
    );
  } finally {
    await stop(fixture.alpha, fixture.userRoot);
    await ledgerReaders.drain();
    removeTempRepository(fixture.root);
  }
});

describe("daemon-multi-repo-lifecycle-cli-write-latency", () => {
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
});

describe("fleet-agent-write-forward", () => {
  const agent = {
    schema: "agent-declaration/v1",
    id: "forwarded-worker",
    name: "Forwarded Worker",
    instructions: "Perform the assigned task and report its verified result.",
    runtimes: [{ type: "codex" }],
  };

  test(
    "edge Agent and Squad writes forward declarations and retain the center revision fence",
    { timeout: 90_000 },
    async (t) => {
      const installation = {
        installationId: "forwarding-codex",
        kindId: "codex" as const,
        executablePath: process.execPath,
        version: "1.0.0",
        observedAt: "2026-11-01T00:00:00.000Z",
      };
      const forwarded: Array<Parameters<DaemonHost["run"]>[1]> = [];
      const f = await fleetNodeClaimFixture(
        t,
        (run) =>
          async (...args) => {
            if (args[1].kind === "agent-install" || args[1].kind === "squad-install") forwarded.push(args[1]);
            return run(...args);
          },
        undefined,
        undefined,
        undefined,
        false,
        {
          runtimeDiscover: async () => [installation],
        },
      );
      await registerFixtureRuntimeInstance(f.host, "lease-repo", localAuthFixture(), {
        instanceId: "forwarding-codex",
        name: "Forwarding Codex",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      });
      // Prove the fixture accepts this declaration before testing its edge transport.
      const control = await f.host.run(
        "lease-repo",
        {
          kind: "agent-install",
          declaration: { ...agent, id: "center-control" },
          expectedVersion: 0,
        },
        localAuthFixture(),
      );
      assert.equal(control.outcome, "applied", JSON.stringify(control));
      const edge = await fleetEdgeHostFixture(t, f);
      const packageSource = path.join(edge.edgeRoot, "edge-only-package");
      mkdirSync(packageSource);
      writeFileSync(path.join(packageSource, "agent.json"), JSON.stringify(agent));
      const parsed = parseThinCommand(
        ["agent", "install", "--source", "edge-only-package", "--expected-version", "0"],
        edge.edgeRoot,
      );
      assert.equal(parsed.ok, true, JSON.stringify(parsed));
      if (!parsed.ok) throw new Error("agent install must parse");
      const action = serializeFleetAction(parsed.command);
      const response = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 100,
        method: parsed.command.method,
        params: { repo: { repoId: "lease-repo" }, payload: { action } },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      const installed = response.result as Record<string, unknown>;
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      assert.equal(installed.ok, true, JSON.stringify(installed));
      assert.deepEqual(forwarded.at(-1)?.declaration, agent);
      assert.equal(Object.hasOwn(forwarded.at(-1)!, "packageSource"), false);
      const beforeStale = f.eventCount();
      const stale = await edge.command({
        kind: "agent-install",
        declaration: { ...agent, name: "Stale overwrite" },
        expectedVersion: 0,
      });
      assert.equal(stale.code, "revision_conflict", JSON.stringify(stale));
      assert.equal(f.eventCount(), beforeStale, "a stale edge write appends no canonical event");
      assert.equal(f.host.status().repos.find((repo) => repo.repoId === "lease-repo")?.state, "attached");
      const invalid = await edge.command({ kind: "agent-install", declaration: { ...agent, schema: "invalid" } });
      assert.equal(
        invalid.code,
        "invalid_manifest",
        JSON.stringify({ invalid, center: f.host.status().repos, edge: edge.host.status().repos }),
      );
      const dualSource = await edge.command({ kind: "agent-install", packageSource, declaration: agent });
      assert.equal(dualSource.ok, false, JSON.stringify(dualSource));
      assert.equal(f.eventCount(), beforeStale, "center schema validation is retained");
      const squad = {
        schema: "squad-declaration/v1",
        id: "forwarded-squad",
        name: "Forwarded Squad",
        leader: "center-control",
        workers: [agent.id],
        leaderTurnBudget: 4,
        roster: "# Forwarded Squad\n\nThe leader coordinates its worker and records task evidence.",
      };
      const squadFile = path.join(edge.edgeRoot, "squad.json");
      writeFileSync(squadFile, JSON.stringify(squad));
      const squadInstalled = await edge.command({
        kind: "squad-install",
        packageSource: squadFile,
        expectedVersion: 0,
      });
      assert.equal(squadInstalled.outcome, "applied", JSON.stringify(squadInstalled));
      for (const action of [
        { kind: "squad-install", declaration: { ...squad, name: "Stale squad" }, expectedVersion: 0 },
        {
          kind: "squad-delete",
          squadId: squad.id,
          expectedVersion: squadInstalled.revision! + 1,
          reason: "Stale delete.",
        },
        { kind: "agent-delete", agentId: agent.id, expectedVersion: installed.revision! + 1, reason: "Stale delete." },
        { kind: "agent-retire", agentId: agent.id, expectedVersion: 0, reason: "Stale retirement." },
      ]) {
        const before = f.eventCount();
        const rejected = await edge.command(action);
        assert.equal(rejected.code, "revision_conflict", JSON.stringify(rejected));
        assert.equal(f.eventCount(), before);
        assert.equal(f.host.status().repos.find((repo) => repo.repoId === "lease-repo")?.state, "attached");
      }
      const squadDeleted = await edge.command({
        kind: "squad-delete",
        squadId: squad.id,
        expectedVersion: squadInstalled.revision,
        reason: "Remove test squad.",
      });
      assert.equal(squadDeleted.outcome, "applied", JSON.stringify(squadDeleted));
      const retired = await edge.command({
        kind: "agent-retire",
        agentId: agent.id,
        expectedVersion: installed.revision,
        reason: "Retire test worker.",
      });
      assert.equal(retired.outcome, "applied", JSON.stringify(retired));
      const inspected = await f.host.run(
        "lease-repo",
        { kind: "agent-inspect", agentId: agent.id },
        localAuthFixture(),
      );
      assert.equal(inspected.outcome, "applied", JSON.stringify(inspected));
      const deleted = await edge.command({
        kind: "agent-delete",
        agentId: agent.id,
        expectedVersion: JSON.parse(String(inspected.evidence)).workspaceRevision,
        reason: "Remove retired worker.",
      });
      assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));

      const policyPackageSource = path.join(edge.edgeRoot, "edge-policy-package");
      mkdirSync(policyPackageSource);
      const policyWorker = { ...agent, id: "edge-cli-policy-worker", name: "Edge CLI Policy Worker" };
      writeFileSync(path.join(policyPackageSource, "agent.json"), JSON.stringify(policyWorker));
      const parsedCreate = parseThinCommand(
        [
          "agent",
          "create",
          "--source",
          "edge-policy-package",
          "--scope",
          "shared",
          "--mcp-policy",
          "inherit",
          "--expected-version",
          "0",
        ],
        edge.edgeRoot,
      );
      assert.equal(parsedCreate.ok, true, JSON.stringify(parsedCreate));
      if (!parsedCreate.ok) throw new Error("agent create must parse");
      const createResponse = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 101,
        method: parsedCreate.command.method,
        params: { repo: { repoId: "lease-repo" }, payload: { action: serializeFleetAction(parsedCreate.command) } },
      });
      assert.ok(
        createResponse && !Array.isArray(createResponse) && "result" in createResponse,
        JSON.stringify(createResponse),
      );
      const createdResult = createResponse.result as Record<string, unknown>;
      assert.equal(createdResult.outcome, "applied", JSON.stringify(createdResult));
      const inspectedCreated = await f.host.run(
        "lease-repo",
        { kind: "agent-inspect", agentId: policyWorker.id },
        localAuthFixture(),
      );
      assert.equal(inspectedCreated.outcome, "applied", JSON.stringify(inspectedCreated));
      const createdEvidence = JSON.parse(String(inspectedCreated.evidence)) as {
        readonly workspaceRevision: number;
        readonly agent: { readonly mcpPolicy?: string };
      };
      assert.equal(createdEvidence.agent.mcpPolicy, "inherit");

      const parsedUpdateClear = parseThinCommand(
        [
          "agent",
          "update",
          policyWorker.id,
          "--clear-mcp-policy",
          "--expected-version",
          String(createdEvidence.workspaceRevision),
        ],
        edge.edgeRoot,
      );
      assert.equal(parsedUpdateClear.ok, true, JSON.stringify(parsedUpdateClear));
      if (!parsedUpdateClear.ok) throw new Error("agent update --clear-mcp-policy must parse");
      const updateResponse = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 102,
        method: parsedUpdateClear.command.method,
        params: {
          repo: { repoId: "lease-repo" },
          payload: { action: serializeFleetAction(parsedUpdateClear.command) },
        },
      });
      assert.ok(
        updateResponse && !Array.isArray(updateResponse) && "result" in updateResponse,
        JSON.stringify(updateResponse),
      );
      const updatedResult = updateResponse.result as Record<string, unknown>;
      assert.equal(updatedResult.outcome, "applied", JSON.stringify(updatedResult));
      const inspectedCleared = await f.host.run(
        "lease-repo",
        { kind: "agent-inspect", agentId: policyWorker.id },
        localAuthFixture(),
      );
      assert.equal(inspectedCleared.outcome, "applied", JSON.stringify(inspectedCleared));
      const clearedAgent = JSON.parse(String(inspectedCleared.evidence)).agent as Record<string, unknown>;
      assert.equal(Object.hasOwn(clearedAgent, "mcpPolicy"), false);

      const beforeDenied = f.eventCount();
      f.owners.keycloak.revoke(
        "person-one",
        "lease-repo",
        actionDeclarations.map(({ kind }) => kind),
      );
      f.owners.keycloak.permit("person-one", "lease-repo", ["repository-read"]);
      const denied = await edge.command({
        kind: "agent-install",
        declaration: { ...agent, id: "denied-worker" },
        expectedVersion: 0,
      });
      assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
      assert.equal(f.eventCount(), beforeDenied, "a reader cannot install an Agent through the edge route");
    },
  );

  test(
    "remote-edge local Agents stay node-local while share, unshare, and local delete cross canonical authority (F-EDGE)",
    { timeout: 90_000 },
    async (t) => {
      const installation = {
        installationId: "edge-scope-codex",
        kindId: "codex" as const,
        executablePath: process.execPath,
        version: "1.0.0",
        observedAt: "2026-11-01T00:00:00.000Z",
      };
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {
        runtimeDiscover: async () => [installation],
      });
      await registerFixtureRuntimeInstance(f.host, "lease-repo", localAuthFixture(), {
        instanceId: "edge-scope-codex",
        name: "Edge Scope Codex",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      });
      const edge = await fleetEdgeHostFixture(t, f, {
        runtimeDiscover: async () => [installation],
      });
      const edgeRuntime = await edge.host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "edge-scope-codex",
          name: "Edge Scope Codex",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "subscription",
        },
        localAuthFixture(),
      );
      assert.equal(edgeRuntime.outcome, "applied", JSON.stringify(edgeRuntime));
      const {
        schema: _schema,
        loginUrl: _loginUrl,
        loginRealm: _loginRealm,
        loginServername: _loginServername,
        loginBrowserUrl: _loginBrowserUrl,
        loginCertificate: _loginCertificate,
        waitTimeoutMs: _waitTimeoutMs,
        ...syncConn
      } = edge.config;
      const syncEdge = async (minRevision?: number) => {
        const synced = await edge.rpc.handle({
          jsonrpc: "2.0",
          id: 299,
          method: "daemon.fleet.edge.sync",
          params: { payload: { ...syncConn, workspaceRoot: edge.edgeRoot, timeoutMs: 30_000 } },
        });
        assert.ok(synced && !Array.isArray(synced) && "result" in synced, JSON.stringify(synced));
        assert.equal((synced.result as Record<string, unknown>).ok, true, JSON.stringify(synced.result));
        assert.equal(
          await waitForFleetReplicaReady(
            { viewRoot: edge.viewRoot, repoId: "lease-repo", nodeId: edge.config.nodeId },
            AbortSignal.timeout(30_000),
          ),
          true,
        );
        if (minRevision !== undefined) {
          await waitForFleetReplicaRevision(
            { viewRoot: edge.viewRoot, repoId: "lease-repo", nodeId: edge.config.nodeId },
            minRevision,
            AbortSignal.timeout(30_000),
          );
        }
      };
      await syncEdge();
      const localPkg = path.join(edge.edgeRoot, "edge-local-agent-pkg");
      mkdirSync(localPkg);
      const localAgent = {
        ...agent,
        id: "edge-private-worker",
        name: "Edge Private Worker",
      };
      writeFileSync(path.join(localPkg, "agent.json"), JSON.stringify(localAgent));

      // 1. Edge CLI `ha agent create` defaults to local scope with zero center events and center invisibility.
      const beforeCreate = f.eventCount();
      const parsedLocalCreate = parseThinCommand(
        ["agent", "create", "--source", "edge-local-agent-pkg", "--expected-version", "0"],
        edge.edgeRoot,
      );
      assert.equal(parsedLocalCreate.ok, true, JSON.stringify(parsedLocalCreate));
      if (!parsedLocalCreate.ok) throw new Error("edge local agent create must parse");
      const createResp = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 201,
        method: parsedLocalCreate.command.method,
        params: {
          repo: { repoId: "lease-repo" },
          payload: { action: serializeFleetAction(parsedLocalCreate.command) },
        },
      });
      assert.ok(createResp && !Array.isArray(createResp) && "result" in createResp, JSON.stringify(createResp));
      assert.equal(
        (createResp.result as Record<string, unknown>).outcome,
        "applied",
        JSON.stringify(createResp.result),
      );
      assert.equal(f.eventCount(), beforeCreate, "local create on remote-edge appends zero center events");
      const centerInspectBeforeShare = await f.host.run(
        "lease-repo",
        { kind: "agent-inspect", agentId: localAgent.id },
        localAuthFixture(),
      );
      assert.equal(centerInspectBeforeShare.outcome, "op_rejected", JSON.stringify(centerInspectBeforeShare));
      const edgeLocalList = await edge.command({ kind: "agent-list", scope: "local" });
      assert.equal(edgeLocalList.outcome, "applied", JSON.stringify(edgeLocalList));
      assert.deepEqual(
        JSON.parse(String(edgeLocalList.evidence)).agents.map((row: { id: string; scope: string }) => [
          row.id,
          row.scope,
        ]),
        [[localAgent.id, "local"]],
      );

      // 2. Edge GUI declaration edit in local scope stays local with zero center events.
      const guiLocalEdit = await edge.command({
        kind: "agent-install",
        declaration: { ...localAgent, scope: "local", instructions: "Updated edge-private instructions." },
        expectedVersion: 1,
      });
      assert.equal(guiLocalEdit.outcome, "applied", JSON.stringify(guiLocalEdit));
      assert.equal(f.eventCount(), beforeCreate, "local edit on remote-edge appends zero center events");

      // 3. Edge CLI `ha agent share <id>` publishes via center canonical writer and removes local copy.
      const parsedShare = parseThinCommand(["agent", "share", localAgent.id, "--expected-version", "2"], edge.edgeRoot);
      assert.equal(parsedShare.ok, true, JSON.stringify(parsedShare));
      if (!parsedShare.ok) throw new Error("edge agent share must parse");
      const shareResp = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 202,
        method: parsedShare.command.method,
        params: { repo: { repoId: "lease-repo" }, payload: { action: serializeFleetAction(parsedShare.command) } },
      });
      assert.ok(shareResp && !Array.isArray(shareResp) && "result" in shareResp, JSON.stringify(shareResp));
      const sharedResult = shareResp.result as Record<string, unknown>;
      assert.equal(sharedResult.outcome, "applied", JSON.stringify(sharedResult));
      assert.ok(f.eventCount() > beforeCreate, "share writes through center canonical event stream");
      const centerInspectAfterShare = await f.host.run(
        "lease-repo",
        { kind: "agent-inspect", agentId: localAgent.id },
        localAuthFixture(),
      );
      assert.equal(centerInspectAfterShare.outcome, "applied", JSON.stringify(centerInspectAfterShare));
      const centerSharedRev = JSON.parse(String(centerInspectAfterShare.evidence)).workspaceRevision as number;
      await syncEdge(centerSharedRev);

      // 4. Edge `ha agent unshare` enforces center agent-delete policy before retaining local copy.
      f.owners.keycloak.revoke("person-one", "lease-repo", ["agent-delete"]);
      const parsedUnshareDenied = parseThinCommand(
        ["agent", "unshare", localAgent.id, "--expected-version", String(centerSharedRev)],
        edge.edgeRoot,
      );
      assert.equal(parsedUnshareDenied.ok, true, JSON.stringify(parsedUnshareDenied));
      if (!parsedUnshareDenied.ok) throw new Error("edge agent unshare must parse");
      const unshareDeniedResp = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 203,
        method: parsedUnshareDenied.command.method,
        params: {
          repo: { repoId: "lease-repo" },
          payload: { action: serializeFleetAction(parsedUnshareDenied.command) },
        },
      });
      assert.ok(
        unshareDeniedResp && !Array.isArray(unshareDeniedResp) && "result" in unshareDeniedResp,
        JSON.stringify(unshareDeniedResp),
      );
      assert.equal((unshareDeniedResp.result as Record<string, unknown>).code, "authorization_denied");

      // 5. Grant agent-delete -> unshare succeeds -> local delete removes edge local file with zero center events.
      f.owners.keycloak.permit("person-one", "lease-repo", ["agent-delete"]);
      const unshareOkResp = await edge.rpc.handle({
        jsonrpc: "2.0",
        id: 204,
        method: parsedUnshareDenied.command.method,
        params: {
          repo: { repoId: "lease-repo" },
          payload: { action: serializeFleetAction(parsedUnshareDenied.command) },
        },
      });
      assert.ok(
        unshareOkResp && !Array.isArray(unshareOkResp) && "result" in unshareOkResp,
        JSON.stringify(unshareOkResp),
      );
      assert.equal(
        (unshareOkResp.result as Record<string, unknown>).outcome,
        "applied",
        JSON.stringify(unshareOkResp.result),
      );
      const centerInspectAfterUnshare = await f.host.run(
        "lease-repo",
        { kind: "agent-inspect", agentId: localAgent.id },
        localAuthFixture(),
      );
      assert.equal(centerInspectAfterUnshare.outcome, "op_rejected", JSON.stringify(centerInspectAfterUnshare));

      const beforeLocalDelete = f.eventCount();
      const localDelete = await edge.command({
        kind: "agent-delete",
        agentId: localAgent.id,
        reason: "Delete edge-local agent.",
        expectedVersion: 1,
      });
      assert.equal(localDelete.outcome, "applied", JSON.stringify(localDelete));
      assert.equal(f.eventCount(), beforeLocalDelete, "local delete on remote-edge appends zero center events");
    },
  );
});
