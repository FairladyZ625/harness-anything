// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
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
} from "./daemon-multi-repo-lifecycle-cli.fixtures.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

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
