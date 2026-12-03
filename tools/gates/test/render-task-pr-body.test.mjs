// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readSubmissionFacts, renderSubmissionFacts } from "../../../packages/kernel/src/domain/submission-facts.ts";
import { checkPrBody } from "../../check-pr-body.mjs";
import { checkPrGovernance } from "../../check-pr-governance.mjs";
import { main as dependencyPolicyMain, validateDependencyDeclaration } from "../dependency-policy.mjs";
import { renderTaskPrBody } from "../render-task-pr-body.mjs";
import { captureGate, commitAll, makeRepo, writeRepoFile } from "./helpers.mjs";
import {
  missingPublicPrCloseoutSections,
  submissionFromCloseout,
} from "../../../packages/kernel/src/domain/transition-document-readiness.ts";

const taskId = "task-private-example",
  governanceFixture = JSON.parse(
    readFileSync(new URL("./fixtures/task-pr-body-governance.json", import.meta.url), "utf8"),
  ),
  firstSha = "1".repeat(40),
  commitSha = "2".repeat(40),
  baseSha = "3".repeat(40),
  template = readFileSync(new URL("../../../.github/pull_request_template.md", import.meta.url), "utf8"),
  lightweightCloseout = readFileSync(
    new URL(
      "../../../packages/preset/assets/software-coding/presets/standard-task/templates/task.closeout.lightweight/en-US.md",
      import.meta.url,
    ),
    "utf8",
  ),
  summary = "The renderer fills this summary from the task closeout.",
  whatChanged = "- Read the closeout sections.\n- Fill the four PR sections.",
  verification = "- Isolated renderer test passed.",
  residualRisk = "- None beyond the template.",
  chineseSummary = "中文摘要：生成器从同一份 closeout 组装中英两段。",
  chineseVerification = "- 中文验证：定向测试通过。",
  closeout = `# Closeout

## Summary

${summary}

## What Changed

${whatChanged}

## Verification

${verification}

## Residual Risk

${residualRisk}

## Same Mechanism Elsewhere

Not emitted into the PR body.

## 摘要

${chineseSummary}

## 验证

${chineseVerification}
`,
  codeSubmission = {
    commitSha,
    deliverables: ["packages/kernel/a.ts"],
    changedFiles: ["packages/kernel/a.ts", "docs/change.md", "packages/old.ts"],
    outputs: ["Deleted-Production-Paths: packages/old.ts"],
    productionDelta: { baseSha, added: 5, deleted: 2, changed: [], unclassified: [] },
  },
  dependencySubmission = {
    ...codeSubmission,
    deliverables: ["packages/authorization/package.json"],
    changedFiles: ["packages/authorization/package.json"],
    outputs: [],
  },
  dependencyCloseout = closeout.replace(
    "## Same Mechanism Elsewhere",
    `## Dependency Change

- Added the \`./testing\` exports subpath.
- No dependency range changed; the lockfile stays in sync.

## Same Mechanism Elsewhere`,
  ),
  manifest = JSON.parse(readFileSync(new URL("../../gate-manifest.json", import.meta.url), "utf8")),
  protectedId = "task_0123456789abcdef0123456789",
  governingDecision = "dec_5DBF5F2B38719E4B52003D178D/C1",
  protectedFiles = ["tools/gate-allowlists/check-fallback-boundaries.json", "tools/gates/cost-budget.json"],
  // A body can reach the renderer from an author or an older template without the governance
  // defaults; the marker pair and the four authored sections are what the renderer requires.
  templateWithoutGovernance = template.replace(/^## Governance Declaration\n[\s\S]*?(?=^## Verification)/mu, "");

function receipt(submission, metadata = {}, id = taskId, decisionRelations = []) {
  return {
    ok: true,
    evidence: JSON.stringify({
      task: { taskId: id, iteration: 1, metadata },
      decisionRelations,
      executions: [
        { taskId: id, iteration: 0, submittedAt: "2026-10-20T00:00:00.000Z", submission: { commitSha: firstSha } },
        {
          taskId: id,
          iteration: 1,
          submittedAt: "2026-10-21T00:00:00.000Z",
          submission,
        },
      ],
    }),
  };
}

function governanceSection(body) {
  return (
    body.match(
      /^##[ \t]+(?:Governance Declaration|Governance 声明|治理声明)[ \t]*\r?\n[\s\S]*?(?=^##[ \t]+|(?![\s\S]))/imu,
    )?.[0] ?? ""
  );
}

function render(submission = codeSubmission, options = {}) {
  return renderTaskPrBody({
    taskId,
    receipt: receipt(submission),
    template,
    closeout,
    ...options,
  });
}

function withChinese(body) {
  return body.includes("## 摘要")
    ? body
    : `${body.replace(/\s+$/u, "")}\n\n## 摘要\n\n${chineseSummary}\n\n## 验证\n\n${chineseVerification}\n`;
}

function assertPassesPrBodyCheck(body, submission = codeSubmission) {
  const result = checkPrBody(body, {
    prTemplate: template,
    eventMigration: { files: submission.changedFiles ?? [] },
  });
  assert.equal(result.ok, true, result.issues.join("\n"));
}

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

/** One consistent lock entry for a fixture manifest; G31 validates exactly these sections. */
function lockFor(manifest) {
  const workspace = { name: manifest.name, version: manifest.version };
  for (const section of DEPENDENCY_SECTIONS)
    if (manifest[section] !== undefined) workspace[section] = manifest[section];
  return { name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: { "": workspace } };
}

function dependencyRepo(beforeFiles, afterFiles) {
  const { rootDir, base } = makeRepo(beforeFiles);
  for (const [filePath, body] of Object.entries(afterFiles)) writeRepoFile(rootDir, filePath, body);
  return { rootDir, base, head: commitAll(rootDir, "fixture dependency cut") };
}

function dependencySubmissionFor({ base, head, changedFiles }) {
  return {
    commitSha: head,
    deliverables: changedFiles,
    changedFiles,
    outputs: [],
    productionDelta: { baseSha: base, added: 1, deleted: 0, changed: [], unclassified: [] },
  };
}

function renderDependencyCut({ submission, rootDir, authoredCloseout = closeout, body = template }) {
  return renderTaskPrBody({
    taskId,
    receipt: receipt(submission),
    template,
    body,
    closeout: authoredCloseout,
    rootDir,
  });
}

/** A frozen cut whose only manifest change is one added exports subpath. */
function exportChangeCut() {
  const before = { name: "fixture", version: "1.0.0", exports: { ".": "./index.js" } },
    after = { ...before, exports: { ".": "./index.js", "./testing": "./testing.js" } },
    { rootDir, base, head } = dependencyRepo(
      { "package.json": JSON.stringify(before), "package-lock.json": JSON.stringify(lockFor(before)) },
      { "package.json": JSON.stringify(after) },
    );
  return {
    rootDir,
    base,
    head,
    submission: dependencySubmissionFor({ base, head, changedFiles: ["package.json"] }),
  };
}

/** Run the generated body through G31's real CLI, not a re-implementation of its declaration check. */
function assertPassesDependencyGate(body, submission, rootDir) {
  const bodyFile = path.join(rootDir, "pr-body.md"),
    previous = process.cwd();
  writeFileSync(bodyFile, body);
  process.chdir(rootDir);
  try {
    const result = captureGate(() =>
      dependencyPolicyMain(["--base", submission.productionDelta.baseSha, "--pr-body-file", bodyFile]),
    );
    assert.equal(result.code, 0, result.stderr);
  } finally {
    process.chdir(previous);
  }
}

test("PR renderer fills the four authored sections from closeout and passes check-pr-body", () => {
  const body = render();
  assert.match(body, new RegExp(`## Summary\\n\\n${summary.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
  assert.match(body, /## What Changed\n\n- Read the closeout sections\.\n- Fill the four PR sections\./u);
  assert.match(body, /## Verification\n\n- Isolated renderer test passed\./u);
  assert.match(body, /## Residual Risk\n\n- None beyond the template\./u);
  assert.doesNotMatch(body, /Not emitted into the PR body\./u, "Same Mechanism Elsewhere stays out of the PR body");
  assert.match(body, new RegExp(`Delivery commit: \\x60${commitSha}\\x60`, "u"));
  assert.match(body, new RegExp(`Merge base: \\x60${baseSha}\\x60`, "u"));
  assert.match(body, /Production delta: \+5\/-2 \(net \+3\)/u);
  assert.match(body, /docs\/change\.md/u);
  assert.equal((body.match(/## Delivery Facts/gu) ?? []).length, 1);
  assert.doesNotMatch(body, new RegExp(taskId, "u"), "the renderer does not add the task id on its own");
  assertPassesPrBodyCheck(body);
});

test("PR renderer keeps the none sentinel when the cut does not touch the dependency surface", () => {
  assert.match(render(), /^Dependency-Change: none$/mu);
});

test("PR renderer preserves exact and suffixed authored risk sections in source order", () => {
  const firstRisk = "A: security issue open.",
    suffixedRisk = "B: critical credentials exposed.",
    authored = closeout.replace(residualRisk, `${firstRisk}\n\n## Residual Risk (security)\n\n${suffixedRisk}`),
    submitted = submissionFromCloseout(authored, codeSubmission),
    body = render(submitted, { closeout: authored });
  assert.ok(submitted.residualRisks.some((risk) => risk.includes(suffixedRisk)));
  assert.ok(body.includes(firstRisk), "the original risk remains verbatim");
  assert.ok(body.includes(suffixedRisk), "the suffixed risk remains verbatim");
  assert.ok(body.indexOf(firstRisk) < body.indexOf(suffixedRisk), "risks retain the authored order");
  assertPassesPrBodyCheck(body);
});

test("PR renderer preserves interleaved repeated risk sections in source order", () => {
  const risks = ["A: issue opened.", "B: issue fixed.", "C: issue reopened."],
    authored = closeout.replace(
      residualRisk,
      `${risks[0]}\n\n## Residual Risk (security)\n\n${risks[1]}\n\n## Residual Risk\n\n${risks[2]}`,
    ),
    submitted = submissionFromCloseout(authored, codeSubmission),
    body = render(submitted, { closeout: authored }),
    englishBody = body.split(/\n#\s+中文\s*$/mu)[0] ?? body,
    riskBody = englishBody.match(/## Residual Risk\n([\s\S]*?)(?=\n## |$)/u)?.[1].trim();
  assert.ok(submitted.residualRisks.includes(risks.join("\n\n")), "the frozen risks retain the authored order");
  assert.equal(riskBody, risks.join("\n\n"), "the PR must end with the reopened issue, matching the frozen risks");
  assertPassesPrBodyCheck(body);
});

test("PR renderer describes an added package export from the frozen diff and passes G31", () => {
  const { rootDir, submission } = exportChangeCut(),
    body = renderDependencyCut({ submission, rootDir });
  assert.match(body, /^Dependency-Change: package\.json: exports \+"\.\/testing"$/mu);
  assert.doesNotMatch(body, /^Dependency-Change: none$/mu);
  assert.deepEqual(
    validateDependencyDeclaration(submission.changedFiles, body),
    [],
    "the rendered body passes G31's own declaration check",
  );
  assertPassesDependencyGate(body, submission, rootDir);
  assertPassesPrBodyCheck(body, submission);
});

test("PR renderer adds the declaration when the author deleted the template sentinel", () => {
  const { rootDir, submission } = exportChangeCut(),
    body = renderDependencyCut({
      submission,
      rootDir,
      body: template.replace("Dependency-Change: none\n", ""),
    });
  assert.match(body, /^Dependency-Change: package\.json: exports \+"\.\/testing"$/mu);
  assert.equal((body.match(/^Dependency-Change:/gmu) ?? []).length, 1);
  assertPassesDependencyGate(body, submission, rootDir);
});

test("PR renderer describes a changed dependency range and the lockfile from the frozen diff", () => {
  const before = { name: "fixture", version: "1.0.0", dependencies: { effect: "1.0.0" } },
    after = { ...before, dependencies: { effect: "2.0.0" } },
    { rootDir, base, head } = dependencyRepo(
      { "package.json": JSON.stringify(before), "package-lock.json": JSON.stringify(lockFor(before)) },
      { "package.json": JSON.stringify(after), "package-lock.json": JSON.stringify(lockFor(after)) },
    ),
    submission = dependencySubmissionFor({ base, head, changedFiles: ["package.json", "package-lock.json"] }),
    body = renderDependencyCut({ submission, rootDir });
  assert.match(
    body,
    /^Dependency-Change: package\.json: dependencies\.effect "1\.0\.0" -> "2\.0\.0"; package-lock\.json changed$/mu,
  );
  assert.deepEqual(validateDependencyDeclaration(submission.changedFiles, body), []);
  assertPassesDependencyGate(body, submission, rootDir);
  assertPassesPrBodyCheck(body, submission);
});

test("PR renderer keeps the none sentinel for a cut with no dependency surface change", () => {
  const manifest = { name: "fixture", version: "1.0.0", dependencies: { effect: "1.0.0" } },
    { rootDir, base } = makeRepo({
      "package.json": JSON.stringify(manifest),
      "package-lock.json": JSON.stringify(lockFor(manifest)),
    });
  writeRepoFile(rootDir, "docs/change.md", "Documentation only.\n");
  const head = commitAll(rootDir, "fixture docs cut"),
    submission = dependencySubmissionFor({ base, head, changedFiles: ["docs/change.md"] }),
    body = renderDependencyCut({ submission, rootDir });
  assert.match(body, /^Dependency-Change: none$/mu);
  assert.deepEqual(validateDependencyDeclaration(submission.changedFiles, body), []);
  assertPassesDependencyGate(body, submission, rootDir);
  assertPassesPrBodyCheck(body, submission);
});

test("PR renderer never emits none for a package.json change with no export or range delta", () => {
  const before = { name: "fixture", version: "1.0.0" },
    after = { ...before, version: "1.0.1" },
    { rootDir, base, head } = dependencyRepo(
      { "package.json": JSON.stringify(before), "package-lock.json": JSON.stringify(lockFor(before)) },
      { "package.json": JSON.stringify(after) },
    ),
    submission = dependencySubmissionFor({ base, head, changedFiles: ["package.json"] }),
    body = renderDependencyCut({ submission, rootDir });
  assert.match(body, /^Dependency-Change: package\.json: no exports or dependency range changes$/mu);
  assert.doesNotMatch(body, /^Dependency-Change: none$/mu);
  assertPassesDependencyGate(body, submission, rootDir);
});

test("an authored Dependency Change section cannot override the diff-derived declaration", () => {
  const { rootDir, submission } = exportChangeCut(),
    authored = dependencyCloseout.replace(
      "- Added the `./testing` exports subpath.\n- No dependency range changed; the lockfile stays in sync.",
      "- Hand-written override prose.",
    ),
    body = renderDependencyCut({ submission, rootDir, authoredCloseout: authored });
  assert.match(body, /^Dependency-Change: package\.json: exports \+"\.\/testing"$/mu);
  assert.doesNotMatch(body, /Hand-written override prose/u);
  assert.doesNotMatch(body, /## Dependency Change/u, "the closeout-only section is not injected as a new PR section");
  assert.ok(body.includes(summary), "the author's Summary remains verbatim");
  assertPassesDependencyGate(body, submission, rootDir);
});

function protectedSubmission() {
  return { ...codeSubmission, changedFiles: [...codeSubmission.changedFiles, ...protectedFiles] };
}

function renderProtected(submission = protectedSubmission(), body = templateWithoutGovernance, decisionRelations = []) {
  return renderTaskPrBody({
    taskId: protectedId,
    receipt: receipt(submission, {}, protectedId, decisionRelations),
    template: templateWithoutGovernance,
    body,
    closeout,
    manifest,
  });
}

test("protected-surface fixture keeps renderer declarations aligned with governance lint", () => {
  const submission = { ...codeSubmission, changedFiles: governanceFixture.changedFiles },
    body = renderTaskPrBody({
      taskId: protectedId,
      receipt: receipt(submission, {}, protectedId),
      template: templateWithoutGovernance,
      closeout,
      manifest: governanceFixture.manifest,
    }),
    lint = checkPrGovernance({
      body,
      changedFiles: submission.changedFiles,
      manifest: governanceFixture.manifest,
    });
  assert.deepEqual(lint.protectedChanges, governanceFixture.expectedProtectedChanges);
  assert.equal(lint.ok, true, lint.issues.join("\n"));
  assert.match(governanceSection(body), /Protected surface touched: yes/u);
  assert.equal(
    checkPrGovernance({
      body: template,
      changedFiles: submission.changedFiles,
      manifest: governanceFixture.manifest,
    }).ok,
    false,
    "the same protected cut without the generated declaration stays lint-red",
  );
});

test("the default PR template renders current governance authority and passes lint", () => {
  const submission = protectedSubmission(),
    body = renderTaskPrBody({
      taskId: protectedId,
      receipt: receipt(submission, {}, protectedId),
      template,
      closeout,
      manifest,
    });
  assert.match(governanceSection(body), new RegExp(`^- Authority: ${protectedId}$`, "mu"));
  assert.doesNotMatch(governanceSection(body), /not applicable|break-glass/iu);
  assert.equal(checkPrGovernance({ body, changedFiles: submission.changedFiles, manifest }).ok, true);
  assertPassesPrBodyCheck(body, submission);
});

test(
  "the production CLI uses the default template and rerenders a manual exception unchanged",
  {
    skip: process.platform === "win32" ? "requires POSIX executable lookup for the renderer's ha subprocess" : false,
  },
  (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-governance-renderer-")),
      submission = protectedSubmission(),
      projection = receipt(submission, {}, protectedId),
      evidence = JSON.parse(projection.evidence);
    evidence.workspacePackagePath = "harness/tasks/protected-example";
    projection.evidence = JSON.stringify(evidence);
    try {
      execFileSync("git", ["init", "-q", root]);
      for (const directory of [".github", "tools", "bin"]) mkdirSync(path.join(root, directory));
      writeFileSync(path.join(root, ".github/pull_request_template.md"), template);
      writeFileSync(path.join(root, "tools/gate-manifest.json"), JSON.stringify(manifest));
      writeFileSync(path.join(root, "receipt.json"), JSON.stringify(projection));
      writeFileSync(path.join(root, "closeout.md"), closeout);
      writeFileSync(
        path.join(root, "bin/ha"),
        `#!${process.execPath}\nconst fs = require("node:fs"); process.stdout.write(fs.readFileSync(process.argv[2] === "task" ? "receipt.json" : "closeout.md"));\n`,
        { mode: 0o755 },
      );
      const options = {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH ?? ""}` },
        },
        cli = fileURLToPath(new URL("../render-task-pr-body.mjs", import.meta.url)),
        first = execFileSync(process.execPath, [cli, "--task", protectedId], options),
        exception = `## Governance Exception\n\n- Break-glass: yes\n- Break-glass reason: urgent incident\n- Break-glass scope: tools/gates/cost-budget.json\n- Follow-up governance task: ${protectedId}\n\n`;
      assert.equal(checkPrGovernance({ body: first, changedFiles: submission.changedFiles, manifest }).ok, true);
      assertPassesPrBodyCheck(first, submission);
      writeFileSync(path.join(root, "body.md"), first.replace("## Verification", `${exception}## Verification`));
      const second = execFileSync(process.execPath, [cli, "--task", protectedId, "--body-file", "body.md"], options);
      assert.equal(exceptionSection(second), exception);
      assert.equal(governanceSection(second), governanceSection(first));
      assert.equal(checkPrGovernance({ body: second, changedFiles: submission.changedFiles, manifest }).ok, true);
      t.diagnostic(
        `default production CLI protected output:\n${governanceSection(second)}lint ok=true; manual preserved=${exceptionSection(second) === exception}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("PR renderer prefers the governing decision recorded on the task", () => {
  const submission = protectedSubmission(),
    body = renderProtected(submission, templateWithoutGovernance, [
      {
        sourceRef: `decision/${governingDecision}`,
        targetRef: `task/${protectedId}`,
        relationType: "derives",
        state: "active",
        strength: "strong",
      },
    ]);
  assert.match(body, new RegExp(`^- Authority: ${governingDecision}$`, "mu"));
  assert.equal(checkPrGovernance({ body, changedFiles: submission.changedFiles, manifest }).ok, true);
});

test("PR renderer generates the governance declaration when the body has no section", (t) => {
  const submission = protectedSubmission(),
    body = renderProtected(submission);
  assert.match(body, /^## Governance Declaration$/mu);
  assert.match(body, /^- Protected surface touched: yes$/mu);
  assert.match(body, new RegExp(`^- Authority: ${protectedId}$`, "mu"));
  assert.ok(body.indexOf("## Governance Declaration") < body.indexOf("## Verification"));
  assert.equal((body.match(/^## Governance Declaration$/gmu) ?? []).length, 1);
  assert.equal(checkPrGovernance({ body, changedFiles: submission.changedFiles, manifest }).ok, true);
  assertPassesPrBodyCheck(body, submission);
  t.diagnostic(
    `protected rendering:\n${governanceSection(body)}lint=${JSON.stringify(checkPrGovernance({ body, changedFiles: submission.changedFiles, manifest }))}`,
  );
});

test("PR renderer removes the default system declaration for an unprotected cut", () => {
  const body = render(codeSubmission, { manifest });
  assert.equal(governanceSection(body), "");
  assert.equal(checkPrGovernance({ body, changedFiles: codeSubmission.changedFiles, manifest }).skipped, true);
});

test("PR renderer does not add a governance declaration to an unprotected cut", (t) => {
  const body = renderProtected(codeSubmission);
  assert.doesNotMatch(body, /^## Governance Declaration$/mu);
  assert.equal(checkPrGovernance({ body, changedFiles: codeSubmission.changedFiles, manifest }).skipped, true);
  assertPassesPrBodyCheck(body);
  t.diagnostic(
    `unprotected rendering: section=${JSON.stringify(governanceSection(body))}; lint=${JSON.stringify(checkPrGovernance({ body, changedFiles: codeSubmission.changedFiles, manifest }))}`,
  );
});

test("re-rendering a protected cut keeps exactly one generated declaration", () => {
  const submission = protectedSubmission(),
    first = renderProtected(submission),
    second = renderProtected(submission, first);
  assert.equal((second.match(/^## Governance Declaration$/gmu) ?? []).length, 1);
  assert.match(second, new RegExp(`^- Authority: ${protectedId}$`, "mu"));
  assert.equal(checkPrGovernance({ body: second, changedFiles: submission.changedFiles, manifest }).ok, true);
  assertPassesPrBodyCheck(second, submission);
});

test("re-rendering refreshes the system scope when the protected set changes", () => {
  const firstSubmission = { ...codeSubmission, changedFiles: [protectedFiles[0]] },
    secondSubmission = { ...codeSubmission, changedFiles: [protectedFiles[1]] },
    first = renderProtected(firstSubmission),
    second = renderProtected(secondSubmission, first);
  assert.ok(!governanceSection(second).includes(`"${protectedFiles[0]}"`));
  assert.ok(governanceSection(second).includes(`"${protectedFiles[1]}"`));
  assert.equal(governanceSection(second), governanceSection(renderProtected(secondSubmission)));
  assert.equal(checkPrGovernance({ body: second, changedFiles: secondSubmission.changedFiles, manifest }).ok, true);
});

test("system declarations come only from the receipt, including with authored closeout governance", () => {
  const body = renderTaskPrBody({
    taskId: protectedId,
    receipt: receipt(protectedSubmission(), {}, protectedId),
    template,
    closeout: `${closeout}\n## Governance Declaration\n- Authority: ADR-9999\n- Break-glass: yes\n`,
    manifest,
  });
  assert.match(governanceSection(body), new RegExp(`^- Authority: ${protectedId}$`, "mu"));
  assert.doesNotMatch(governanceSection(body), /ADR-9999|break-glass/iu);
  assert.equal(checkPrGovernance({ body, changedFiles: protectedSubmission().changedFiles, manifest }).ok, true);
});

test("a generated declaration cites only ledger facts and marks a missing authorization", () => {
  const submission = protectedSubmission(),
    withoutDecision = renderProtected(submission),
    withDecision = renderProtected(submission, templateWithoutGovernance, [
      {
        sourceRef: `decision/${governingDecision}`,
        targetRef: `task/${protectedId}`,
        relationType: "derives",
        state: "active",
        strength: "strong",
      },
    ]);
  assert.match(withoutDecision, new RegExp(`^- Authority: ${protectedId}$`, "mu"));
  assert.match(withoutDecision, /^- Authorization: 授权：仅 task，待评审确认$/mu);
  assert.doesNotMatch(governanceSection(withoutDecision), /break-glass/iu);
  assert.match(withDecision, new RegExp(`^- Authority: ${governingDecision}$`, "mu"));
  assert.match(withDecision, new RegExp(`^- Task: ${protectedId}$`, "mu"));
  assert.doesNotMatch(withDecision, /待评审确认/u);
  assert.doesNotMatch(governanceSection(withDecision), /break-glass/iu);
  assert.equal(checkPrGovernance({ body: withoutDecision, changedFiles: submission.changedFiles, manifest }).ok, true);
});

test("re-rendering an unprotected cut removes the previous system declaration", () => {
  const first = renderProtected(protectedSubmission()),
    second = renderProtected(codeSubmission, first);
  assert.match(governanceSection(first), /^- Protected surface touched: yes$/mu);
  assert.equal(governanceSection(second), "");
  assert.equal(checkPrGovernance({ body: second, changedFiles: codeSubmission.changedFiles, manifest }).skipped, true);
});

for (const heading of ["Governance Declaration", "Governance 声明", "治理声明"]) {
  test(`the system-owned ${heading} is rewritten from current ledger facts`, () => {
    const input = templateWithoutGovernance.replace(
        "## Verification",
        `## ${heading}\n\n- Authority: ADR-9999\n- Break-glass: yes\n\n## Verification`,
      ),
      rendered = renderProtected(protectedSubmission(), input);
    assert.match(governanceSection(rendered), new RegExp(`^- Authority: ${protectedId}$`, "mu"));
    assert.doesNotMatch(governanceSection(rendered), /ADR-9999|break-glass/iu);
    assert.equal(
      checkPrGovernance({ body: rendered, changedFiles: protectedSubmission().changedFiles, manifest }).ok,
      true,
    );
  });
}

test("all old system sections are replaced by one current declaration", () => {
  const input = template.replace("## Verification", "## 治理声明\n- Authority: ADR-9999\n\n## Verification"),
    rendered = renderProtected(protectedSubmission(), input);
  assert.equal((rendered.match(/^## (?:Governance Declaration|治理声明)$/gmu) ?? []).length, 1);
  assert.doesNotMatch(rendered, /ADR-9999/u);
});

function exceptionSection(body) {
  return (
    body.match(/^##[ \t]+(?:Governance Exception|治理例外)[ \t]*\r?\n[\s\S]*?(?=^##[ \t]+|(?![\s\S]))/imu)?.[0] ?? ""
  );
}

for (const heading of ["Governance Exception", "治理例外"]) {
  for (const submission of [protectedSubmission(), codeSubmission]) {
    test(`the manual ${heading} survives rerendering verbatim (${submission === codeSubmission ? "unprotected" : "protected"})`, () => {
      const authored = `## ${heading}\r\n\r\n### Emergency record\r\n- Break-glass: yes\r\n- Break-glass reason: urgent incident  \r\n- Break-glass scope: tools/gates/cost-budget.json\r\n- Follow-up governance task: ${protectedId}\r\n\r\n`,
        input = template.replace("## Verification", `${authored}## Verification`),
        rendered = renderProtected(submission, input),
        second = renderProtected(submission, rendered);
      assert.equal(exceptionSection(rendered), authored);
      assert.equal(exceptionSection(second), authored);
      assert.doesNotMatch(governanceSection(second), /break-glass/iu);
      assert.equal(checkPrGovernance({ body: second, changedFiles: submission.changedFiles, manifest }).ok, true);
      assertPassesPrBodyCheck(second, submission);
    });
  }
}

test("an incomplete manual exception is preserved and still fails lint beside generated authority", (t) => {
  const authored = "## Governance Exception\n\n- Break-glass: yes\n\n",
    input = template.replace("## Verification", `${authored}## Verification`),
    body = renderProtected(protectedSubmission(), input),
    governance = checkPrGovernance({ body, changedFiles: protectedSubmission().changedFiles, manifest });
  assert.equal(exceptionSection(body), authored);
  assert.equal(governance.ok, false);
  for (const required of ["break-glass reason", "break-glass scope", "follow-up governance task"])
    assert.ok(governance.issues.some((issue) => issue.includes(required)));
  t.diagnostic(`preserved incomplete manual exception:\n${exceptionSection(body)}lint=${JSON.stringify(governance)}`);
});

test("manual supplement text is preserved without being used as system authorization", () => {
  const authored = "## Governance Exception\n\nReviewer notes; no emergency claimed.\n\n",
    input = template.replace("## Verification", `${authored}## Verification`),
    body = renderProtected(protectedSubmission(), input);
  assert.equal(exceptionSection(body), authored);
  assert.match(governanceSection(body), new RegExp(`^- Authority: ${protectedId}$`, "mu"));
});

test("the renderer does not create a manual section from the template or closeout", () => {
  const body = renderTaskPrBody({
    taskId: protectedId,
    receipt: receipt(protectedSubmission(), {}, protectedId),
    template,
    closeout: `${closeout}\n## Governance Exception\n- Break-glass: yes\n`,
    manifest,
  });
  assert.equal(exceptionSection(body), "");
});

test("a non-derived or inactive decision is not generated as governance authority", () => {
  for (const relation of [
    { relationType: "narrows", state: "active" },
    { relationType: "derives", state: "retired" },
  ]) {
    const body = renderProtected(protectedSubmission(), templateWithoutGovernance, [
      {
        sourceRef: `decision/${governingDecision}`,
        targetRef: `task/${protectedId}`,
        ...relation,
      },
    ]);
    assert.match(body, new RegExp(`^- Authority: ${protectedId}$`, "mu"));
    assert.doesNotMatch(governanceSection(body), new RegExp(governingDecision, "u"));
    assert.doesNotMatch(governanceSection(body), /break-glass/iu);
  }
});

test("PR renderer treats a lockfile-only cut as a dependency change", () => {
  const manifest = { name: "fixture", version: "1.0.0", dependencies: { effect: "1.0.0" } },
    beforeLock = lockFor(manifest),
    afterLock = {
      ...beforeLock,
      packages: { ...beforeLock.packages, "node_modules/effect": { version: "1.0.0" } },
    },
    { rootDir, base, head } = dependencyRepo(
      { "package.json": JSON.stringify(manifest), "package-lock.json": JSON.stringify(beforeLock) },
      { "package-lock.json": JSON.stringify(afterLock) },
    ),
    submission = dependencySubmissionFor({ base, head, changedFiles: ["package-lock.json"] }),
    body = renderDependencyCut({ submission, rootDir });
  assert.match(body, /^Dependency-Change: package-lock\.json changed$/mu);
  assert.deepEqual(validateDependencyDeclaration(["package-lock.json"], body), []);
  assertPassesDependencyGate(body, submission, rootDir);
});

test("a dependency cut never leaves none, and a duplicated authored declaration still fails G31", () => {
  const { rootDir, submission } = exportChangeCut(),
    body = renderDependencyCut({ submission, rootDir });
  assert.doesNotMatch(body, /^Dependency-Change: none$/mu);
  const duplicated = renderDependencyCut({
    submission,
    rootDir,
    authoredCloseout: closeout.replace(summary, `${summary}\nDependency-Change: extra`),
  });
  assert.equal((duplicated.match(/^Dependency-Change:/gmu) ?? []).length, 2);
  assert.notDeepEqual(validateDependencyDeclaration(submission.changedFiles, duplicated), []);
});

test("the lightweight closeout skeleton renders through the normal PR publication path", () => {
  const authored = withChinese(
      lightweightCloseout.replace(
        "List the concrete changes delivered. Keep this separate from the outcome summary.",
        "The renderer now receives distinct summary and change sections.",
      ),
    ),
    body = renderTaskPrBody({
      taskId,
      receipt: receipt(codeSubmission, { profileId: "lightweight" }),
      template,
      closeout: authored,
    });
  assert.match(body, /## What Changed\n\nThe renderer now receives distinct summary and change sections\./u);
  assert.match(body, /## Residual Risk\n\nAccepted residual risks are recorded in the Verification section\./u);
  assertPassesPrBodyCheck(body);
});

test("a closeout without required English level-two headings is rejected with repair guidance", () => {
  assert.throws(
    () =>
      renderTaskPrBody({
        taskId,
        receipt: receipt(codeSubmission, { profileId: "lightweight" }),
        template,
        closeout: withChinese("# Closeout\n\n### 摘要\n\nSummary prose.\n\n### 验证\n\nRan the test.\n"),
      }),
    /non-empty level-two sections ## Summary, ## What Changed, ## Verification.*add those headings/u,
  );
});

test("PR renderer refuses a closeout with missing required sections instead of nesting the source", () => {
  const partial = withChinese("# Closeout\n\n## Summary\n\nOnly a summary.\n"),
    renderPartial = () => render(codeSubmission, { closeout: partial });
  assert.throws(renderPartial, /non-empty level-two sections ## What Changed, ## Verification/u);
});

test("PR renderer publishes the incident Chinese heading into Verification", () => {
  const incident = withChinese(
      closeout.replace(verification, "- exit 0.").replace(chineseVerification, "- 中文验证：定向测试通过。"),
    ),
    body = render(codeSubmission, { closeout: incident });
  assert.match(body, /## Verification\n\n- exit 0\./u);
  assertPassesPrBodyCheck(body);
});

test("PR renderer publishes authored markers and headings without minting machine structure", () => {
  const marker = closeout.replace(summary, `${summary} <!-- harness:submission-facts:start -->`),
    marked = render(codeSubmission, { closeout: marker });
  assert.equal((marked.match(/<!-- harness:submission-facts:start -->/gu) ?? []).length, 1);
  assert.match(marked, /&lt;!-- harness:submission-facts:start --&gt;/u);

  const injected = closeout.replace(summary, "Real summary.\n\n```text\n## Injected\n```"),
    body = render(codeSubmission, { closeout: injected });
  assert.doesNotMatch(body, /^## Injected$/mu);
  assert.match(body, /### Injected/u);
  assertPassesPrBodyCheck(body);
});

test("PR renderer publishes authored prose without judging placeholders or declarations", () => {
  const cases = [
    closeout,
    closeout.replace("- None beyond the template.", "none"),
    closeout.replace(verification, "- exit 0. Incident details are recorded under 验收与原始结果."),
    closeout.replace(summary, "Ready."),
    closeout.replace(summary, "<placeholder> TBD\nEvent-Migration: ha migrate unknown"),
    dependencyCloseout.replace("Added the", "<!-- harness:submission-facts:start --> Added the"),
  ];
  for (const body of cases) {
    const rendered = renderTaskPrBody({
      taskId,
      receipt: receipt(dependencySubmission),
      template,
      closeout: body,
    });
    assert.equal((rendered.match(/<!-- harness:submission-facts:start -->/gu) ?? []).length, 1);
  }
  const placeholder = render(codeSubmission, { closeout: closeout.replace(residualRisk, "none") });
  assert.match(placeholder, /## Residual Risk\n\nnone/u, "author's claim is preserved without inventing risk findings");
  assert.equal(checkPrBody(placeholder).ok, false, "standalone PR lint retains its own contract");
});

test("an omitted optional Residual Risk section replaces the PR template placeholder", () => {
  const authored = closeout.replace(/## Residual Risk[\s\S]*?(?=## Same Mechanism Elsewhere)/u, ""),
    body = render(codeSubmission, { closeout: authored });
  assert.match(body, /## Residual Risk\n\nAccepted residual risks are recorded in the Verification section\./u);
  assert.doesNotMatch(body, /## Residual Risk\n\n-/u);
  assertPassesPrBodyCheck(body);
});

test("closeout headings inside HTML comments do not satisfy publication sections", () => {
  const commented = `# Closeout

<!--
## Summary

Example summary.

## What Changed

Example changes.

## Verification

Example verification.
-->

## 摘要

中文摘要。

## 验证

中文验证。
`;
  assert.throws(
    () => render(codeSubmission, { closeout: commented }),
    /non-empty level-two sections ## Summary, ## What Changed, ## Verification/u,
  );
});

test("a closeout containing only unknown sections is rejected with required heading names", () => {
  const authored = withChinese(
    "# Closeout\n\n## Earlier evidence\n\nFirst observation.\n\n## Later evidence\n\nSecond observation.\n",
  );
  assert.throws(
    () => render(codeSubmission, { closeout: authored }),
    /non-empty level-two sections ## Summary, ## What Changed, ## Verification/u,
  );
});

test("PR renderer renders the frozen cut when HEAD is not the delivery commit", () => {
  const body = render(codeSubmission, { headSha: firstSha });
  assert.match(body, new RegExp(`Delivery commit: \\x60${commitSha}\\x60`, "u"));
  assert.doesNotMatch(body, /HEAD differs|amend the submission/u);
});

test("re-rendering a body refreshes delivery facts but keeps authored sections", () => {
  const initial = render(),
    edited = initial.replace(summary, "Hand-edited summary."),
    refreshed = render(
      { ...codeSubmission, productionDelta: { ...codeSubmission.productionDelta, added: 8 } },
      { body: edited },
    );
  assert.match(refreshed, /Hand-edited summary\./u);
  assert.doesNotMatch(
    refreshed.split(/\n#\s+中文\s*$/mu)[0] ?? "",
    new RegExp(summary.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
  );
  assert.match(refreshed, /Production delta: \+8\/-2 \(net \+6\)/u);
  assert.equal((refreshed.match(/## Delivery Facts/gu) ?? []).length, 1);
  assertPassesPrBodyCheck(refreshed);
});

test("a baseline closeout without What Changed is rejected instead of reusing Summary", () => {
  const historical = closeout.replace(/## What Changed[\s\S]*?(?=## Verification)/u, "");
  assert.doesNotMatch(historical, /## What Changed/u, "the fixture reproduces the pre-scaffold closeout");
  assert.throws(
    () => render(codeSubmission, { closeout: historical }),
    /non-empty level-two sections ## What Changed/u,
  );
});

test("PR renderer recognises Chinese section aliases alongside required English sections", () => {
  const chinese = `# Closeout

## Summary

English summary.

## What Changed

- English change.

## Verification

- English verification.

## Residual Risk

- None identified.

## 概要

中文概要。

## 改动

- 中文改动。

## 验证

- 中文验证。

## 剩余风险

- 中文风险。
`;
  const body = render(codeSubmission, { closeout: chinese });
  for (const value of ["中文概要。", "- 中文改动。", "- 中文验证。", "- 中文风险。"])
    assert.match(body, new RegExp(value, "u"));
  assert.match(body, /## 摘要\n\n中文概要。/u);
  assert.match(body, /## 改动内容\n\n- 中文改动。/u);
  assert.match(body, /## 验证\n\n- 中文验证。/u);
  assert.match(body, /## 残余风险\n\n- 中文风险。/u);
  assertPassesPrBodyCheck(body);
});

// review-facts' bilingualVerification requires these two structural headings; the public suite
// cannot import the private script, so the assertion pins the exact shape it reads and the
// negative control below proves removing the block makes it fail.
function assertBilingualShape(body) {
  assert.match(body, /^#\s+English\s*$/imu);
  assert.match(body, /^#\s+中文\s*$/mu);
  assert.match(body, /^#{1,3}\s+(?:验证|验证记录|验证结果)(?:\s|$)/mu);
}

test("the rendered body satisfies the bilingual headings review facts reads", () => {
  const body = render();
  assertBilingualShape(body);
  assert.ok(body.includes(`## 摘要\n\n${chineseSummary}`), "the Chinese summary carries the authored Chinese summary");
  assert.ok(body.includes(`## 验证\n\n${chineseVerification}`), "the Chinese verification carries the authored text");
  const chineseBlock = body.slice(body.lastIndexOf("\n# 中文\n"));
  assert.doesNotMatch(
    chineseBlock,
    /Isolated renderer test passed|The renderer fills this summary/u,
    "English prose stays out of the Chinese block",
  );
  assertPassesPrBodyCheck(body);
});

test("an English-only closeout is rejected instead of publishing English under Chinese headings", () => {
  assert.throws(
    () =>
      render(codeSubmission, {
        closeout:
          "# Closeout\n\n## Summary\n\nEnglish only.\n\n## What Changed\n\nAn English change.\n\n## Verification\n\n- English only.\n",
      }),
    /## 摘要 and ## 验证/u,
    "the writing boundary names the missing Chinese sections",
  );
});

// The English PR publication headings are a repository rendering contract. The bilingual Chinese
// completeness list remains the kernel judgment shared with `ha task submit`.
test("the renderer reports exactly the kernel judgment's missing Chinese sections", () => {
  const partial =
      "# Closeout\n\n## Summary\n\nEnglish.\n\n## What Changed\n\nChanged behavior.\n\n## Verification\n\n- exit 0.\n\n## 摘要\n\n中文摘要。\n",
    missing = missingPublicPrCloseoutSections(partial).chinese;
  assert.deepEqual(missing, ["验证"], "the kernel understands the authored summary and wants only verification");
  assert.throws(
    () => render(codeSubmission, { closeout: partial }),
    (error) => error instanceof Error && error.message.includes(`## ${missing.join(" and ## ")}`),
    "the renderer reports the kernel's exact missing list",
  );
});

test("removing the generated Chinese block fails the bilingual assertion", () => {
  const body = render(),
    withoutChinese = body.replace(/^#\s+中文\s*$[\s\S]*$/mu, "");
  assertBilingualShape(body);
  assert.throws(
    () => assertBilingualShape(withoutChinese),
    /中文/u,
    "the negative control must detect the removed block",
  );
});

test("a bilingual closeout feeds each language block from its own sections", () => {
  const bilingual = `# Closeout

## Summary

English summary.

## What Changed

- Changed behavior.

## Residual Risk

- None identified.

## 摘要

中文摘要。

## Verification

- English verification.

## 验证

- 中文验证。
`;
  const body = render(codeSubmission, { closeout: bilingual });
  assert.match(body, /## Summary\n\nEnglish summary\./u);
  assert.match(body, /## 摘要\n\n中文摘要。/u);
  assert.match(body, /## Verification\n\n- English verification\./u);
  assert.match(body, /## 验证\n\n- 中文验证。/u);
  assertPassesPrBodyCheck(body);
});

test("re-rendering replaces the single generated Chinese block", () => {
  const refreshed = render(codeSubmission, { body: render() });
  assert.equal((refreshed.match(/^# 中文$/gmu) ?? []).length, 1, "one body carries one generated Chinese block");
  assert.ok(
    refreshed.includes(`## 验证\n\n${chineseVerification}`),
    "the re-render keeps the authored Chinese verification",
  );
  assertPassesPrBodyCheck(refreshed);
});

test("PR renderer keeps authored top-level headings from adding a new section", () => {
  const body = render(codeSubmission, {
    closeout: closeout.replace(summary, "Real summary.\n\n```text\n## Injected\n```"),
  });
  assert.doesNotMatch(body, /^## Injected$/mu);
  assert.match(body, /### Injected/u);
});

test("PR renderer keeps a task-id branch name authored in the closeout", () => {
  const branchName = "task_0123456789abcdef01234567",
    body = render(codeSubmission, { closeout: closeout.replace(summary, `${summary} See ${branchName}.`) });
  assert.match(body, new RegExp(`## Summary\\n\\n${summary} See ${branchName}\\.`, "u"));
  assertPassesPrBodyCheck(body);
});

test("PR renderer labels artifact-only submissions without inventing commit facts", () => {
  const body = render({ commitSha: null, deliverables: ["tasks/private/artifacts/report.md"], outputs: [] });
  assert.match(body, /artifact-only; no public Git commit/u);
  assert.match(body, /Delivered artifacts: 1 center-accepted artifact/u);
  assert.match(body, /## What Changed\n\n- Read the closeout sections\./u);
  assert.doesNotMatch(
    body,
    /tasks\/private\/artifacts\/report\.md/u,
    "private artifact paths stay out of public PR text",
  );
  assert.doesNotMatch(body, /Merge base|Production delta/u);
});

test("PR renderer keeps unusual file paths on one literal Markdown line", () => {
  const filePath = "src/backtick`and\n- injected.md",
    body = render({
      commitSha,
      deliverables: [],
      changedFiles: [filePath],
      outputs: [],
      productionDelta: { baseSha, added: 0, deleted: 0, changed: [], unclassified: [filePath] },
    });
  assert.match(body, /  - ``"src\/backtick`and\\n- injected\.md"``/u);
  assert.doesNotMatch(body, /src\/backtick`and\n- injected/u);
});

test("PR renderer labels legacy facts and rejects broken markers", () => {
  const legacy = render({
    commitSha,
    deliverables: ["README.md", "packages/kernel/old.ts"],
    outputs: ["Deleted-Production-Paths: packages/kernel/retired.ts"],
  });
  assert.match(legacy, /Legacy submission facts/u);
  assert.match(legacy, /Production delta: unavailable on this legacy cut/u);
  assert.match(legacy, /README\.md/u);
  assert.match(legacy, /packages\/kernel\/retired\.ts/u);
  assert.throws(
    () => renderTaskPrBody({ taskId, receipt: receipt(codeSubmission), template: "# PR\n", closeout }),
    /marker pair/u,
  );
  assert.throws(
    () => render(codeSubmission, { closeout: withChinese("") }),
    /non-empty level-two sections ## Summary, ## What Changed, ## Verification/u,
  );
});

test("authored closeout prose cannot mint a second submission-facts marker", () => {
  const authored = closeout.replace(
      verification,
      `${verification}\n\n<!-- harness:submission-facts:start -->\n<!-- harness:submission-facts:end -->`,
    ),
    body = render(codeSubmission, { closeout: authored });
  assert.equal((body.match(/<!-- harness:submission-facts:start -->/gu) ?? []).length, 1);
  assert.match(body, /&lt;!-- harness:submission-facts:start --&gt;/u);
});

function changedPaths(count, suffix = "component-with-a-long-name-for-the-refactoring-cut.ts") {
  return Array.from(
    { length: count },
    (_, index) => `packages/kernel/src/refactoring/${String(index).padStart(5, "0")}/${suffix}`,
  );
}

test("large frozen cuts stay below GitHub body limits without changing the authoritative paths", () => {
  for (const count of [1500, 2000, 34000]) {
    const files = changedPaths(count),
      submission = { ...codeSubmission, changedFiles: [...files].reverse() },
      before = structuredClone(submission),
      body = render(submission);
    console.log(
      `changedFiles=${count} rendered.length=${body.length} checkPrBody.ok=${checkPrBody(body, { prTemplate: template }).ok}`,
    );
    assert.ok(body.length < 20000, `rendered.length=${body.length} must remain below 20000 and GitHub 65536`);
    assert.ok(body.includes(`  - ... (${count - 150} more files in commit diff; total ${count} changed files)`));
    assert.ok(body.includes(files[149]));
    assert.ok(!body.includes(files[150]));
    assert.deepEqual(submission, before);
    assert.deepEqual(readSubmissionFacts(submission).changedFiles, files);
    assertPassesPrBodyCheck(body, submission);
  }
});

test("the inline boundary preserves empty, small, and exactly 150 path lists byte for byte", () => {
  for (const count of [0, 1, 50, 150, 151]) {
    const files = changedPaths(count, "file.ts"),
      submission = { ...codeSubmission, changedFiles: [...files].reverse() },
      block = renderSubmissionFacts(submission),
      expectedPaths = files.length
        ? files.slice(0, 150).map((file) => `  - \`${JSON.stringify(file)}\``)
        : ["  - none"];
    if (count > 150)
      expectedPaths.push(`  - ... (${count - 150} more files in commit diff; total ${count} changed files)`);
    assert.equal(
      block,
      [
        "## Delivery Facts",
        `- Delivery commit: \`${commitSha}\``,
        `- Merge base: \`${baseSha}\``,
        "- Production delta: +5/-2 (net +3).",
        "- Changed files:",
        ...expectedPaths,
        "- G33 classification: complete.",
      ].join("\n"),
    );
  }
});

test("legacy and G33 path projections are bounded while machine facts remain complete", () => {
  const files = changedPaths(2000),
    legacy = {
      ...codeSubmission,
      deliverables: files,
      changedFiles: undefined,
      productionDelta: undefined,
      outputs: [],
    },
    unclassified = {
      ...codeSubmission,
      changedFiles: files,
      productionDelta: { ...codeSubmission.productionDelta, unclassified: [...files].reverse() },
    },
    before = structuredClone(unclassified);
  for (const submission of [legacy, unclassified]) {
    const body = render(submission);
    assert.ok(body.length < 65536, `rendered.length=${body.length}`);
    assert.ok(body.includes("1850 more files in commit diff; total 2000 changed files"));
    assertPassesPrBodyCheck(body, submission);
  }
  const block = renderSubmissionFacts(unclassified);
  assert.match(block, /G33 unclassified production paths:/u);
  assert.match(block, /1850 more unclassified paths; total 2000 unclassified paths/u);
  assert.match(block, /Production delta: \+5\/-2 \(net \+3\)/u);
  assert.deepEqual(unclassified, before);
});

test("encoded long paths have a character boundary as well as a row boundary", () => {
  const files = changedPaths(2000, `${"界😀`".repeat(500)}.ts`),
    submission = {
      ...codeSubmission,
      changedFiles: files,
      productionDelta: { ...codeSubmission.productionDelta, unclassified: files },
    },
    body = render(submission);
  assert.ok(body.length < 65536, `rendered.length=${body.length}`);
  assert.match(body, /more files in commit diff; total 2000 changed files/u);
  assert.match(body, /more unclassified paths; total 2000 unclassified paths/u);
  assertPassesPrBodyCheck(body, submission);
});

test("a bounded 1500-path body passes every gate in the real PR body workflow", (context) => {
  const directory = mkdtempSync(path.join(tmpdir(), "bounded-pr-body-")),
    bodyFile = path.join(directory, "body.md"),
    submission = {
      ...codeSubmission,
      changedFiles: [...changedPaths(1500), "tools/gates/test/render-task-pr-body.test.mjs"],
    },
    body = render(submission, { taskId: protectedId, receipt: receipt(submission, {}, protectedId) });
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(bodyFile, body);
  const output = execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../check-pr-body-workflow.mjs", import.meta.url)),
      "--body-file",
      bodyFile,
      // This body describes synthetic paths. The dispatch branch can carry an unrelated protected cut.
      "--base",
      "HEAD",
    ],
    { cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8" },
  );
  console.log(output);
  assert.match(output, /PR body workflow passed: 5 gate\(s\) across 2 job\(s\)/u);
});

test("path truncation keeps every verification entry in the authored section", () => {
  const verificationEntries = Array.from({ length: 200 }, (_, index) => `- Verified test ${index}: passed.`),
    submission = { ...codeSubmission, changedFiles: changedPaths(2000) },
    body = render(submission, { closeout: closeout.replace(verification, verificationEntries.join("\n")) });
  for (const entry of verificationEntries) assert.ok(body.includes(entry), entry);
  assertPassesPrBodyCheck(body, submission);
});
