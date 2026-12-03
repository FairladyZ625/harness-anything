// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { missingPublicPrCloseoutSections, renderTaskPrBody, type SubmissionV1 } from "@harness-anything/kernel";
import { commit, derive, fixture, git, put } from "./closeout-submission-cut.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const template = readFileSync(new URL("../../../.github/pull_request_template.md", import.meta.url), "utf8");

function publicGitHubRepo(t: test.TestContext): { readonly root: string; readonly commitSha: string } {
  const { root } = fixture(t),
    origin = mkdtempSync(path.join(tmpdir(), "ha-bilingual-origin-"));
  t.after(() => removeTempRepository(origin));
  git(origin, "init", "--bare", "-q", "--initial-branch=main");
  git(root, "remote", "add", "origin", "https://github.com/acme/project.git");
  git(root, "config", `url.file://${origin}.insteadOf`, "https://github.com/acme/project.git");
  put(root, "harness/harness.yaml", "settings:\n  hosting:\n    provider: github\n    host: github.com\n");
  git(root, "push", "-q", "--set-upstream", "origin", "main");
  put(root, "feature.ts", "export const feature = 1;\n");
  return { root, commitSha: commit(root) };
}

function sampleSubmission(commitSha: string): SubmissionV1 {
  return {
    commitSha,
    completionClaim: "Delivered.",
    verificationNotes: ["- exit 0."],
    residualRisks: [],
    knownGaps: [],
    deliverables: ["feature.ts"],
    outputs: [],
    changedFiles: ["feature.ts"],
    productionDelta: { baseSha: "a".repeat(40), added: 1, deleted: 0, changed: [], unclassified: [] },
    completionContract: {} as never,
  };
}

test("task-submit and PR body renderer enforce the exact same bilingual closeout SSoT", async (t) => {
  const { root, commitSha } = publicGitHubRepo(t);
  const chineseOnly = "# Closeout\n\n## 摘要\n\n仅中文交付。\n\n## 验证\n\n- 定向测试通过。\n";
  const englishOnly =
    "# Closeout\n\n## Summary\n\nEnglish only.\n\n## What Changed\n\n- Added feature.ts.\n\n## Verification\n\n- exit 0.\n";
  const complete = `${englishOnly}\n## 摘要\n\n完整双语交付。\n\n## 验证\n\n- 定向测试通过。\n`;

  // 1. Chinese-only closeout: task-submit rejects immediately and lists all 3 missing English headings.
  assert.deepEqual(missingPublicPrCloseoutSections(chineseOnly).all, ["Summary", "What Changed", "Verification"]);
  await assert.rejects(
    derive(
      root,
      "Delivered.",
      undefined,
      ["lint"],
      undefined,
      undefined,
      commitSha,
      "repository-diff",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      chineseOnly,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { readonly code?: string }).code, "invalid_submission");
      assert.match(error.message, /## Summary, ## What Changed, ## Verification/u);
      return true;
    },
  );
  assert.throws(
    () =>
      renderTaskPrBody({
        taskId: "task_0123456789abcdef0123456789",
        submission: sampleSubmission(commitSha),
        profileId: "baseline",
        decisionAuthority: null,
        template,
        closeout: chineseOnly,
      }),
    /## Summary, ## What Changed, ## Verification/u,
  );

  // 2. English-only closeout: task-submit rejects immediately and lists both missing Chinese headings.
  assert.deepEqual(missingPublicPrCloseoutSections(englishOnly).all, ["摘要", "验证"]);
  await assert.rejects(
    derive(
      root,
      "Delivered.",
      undefined,
      ["lint"],
      undefined,
      undefined,
      commitSha,
      "repository-diff",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      englishOnly,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { readonly code?: string }).code, "invalid_submission");
      assert.match(error.message, /## 摘要, ## 验证/u);
      return true;
    },
  );
  assert.throws(
    () =>
      renderTaskPrBody({
        taskId: "task_0123456789abcdef0123456789",
        submission: sampleSubmission(commitSha),
        profileId: "baseline",
        decisionAuthority: null,
        template,
        closeout: englishOnly,
      }),
    /## 摘要 and ## 验证/u,
  );

  // 3. Complete bilingual closeout passes both task-submit and PR body renderer.
  assert.deepEqual(missingPublicPrCloseoutSections(complete).all, []);
  const packet = await derive(
    root,
    "Delivered.",
    undefined,
    ["lint"],
    undefined,
    undefined,
    commitSha,
    "repository-diff",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    complete,
  );
  const rendered = renderTaskPrBody({
    taskId: "task_0123456789abcdef0123456789",
    submission: { ...sampleSubmission(commitSha), ...packet },
    profileId: "baseline",
    decisionAuthority: null,
    template,
    closeout: complete,
  });
  assert.match(rendered, /## Summary\n\nEnglish only\./u);
  assert.match(rendered, /## 摘要\n\n完整双语交付。/u);
});
