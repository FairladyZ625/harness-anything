// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { classifyTextualArtifactPath, sha256Text } from "@harness-anything/kernel";
import { cloneGoldenSqliteStoreFiles } from "../../../tools/fixtures/golden-ledger.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { fixtureFence, settleSettingsEvent } from "./repo-settings.fixture.ts";
import { executionId, fixture, taskId, principal, owner } from "./task-completion-review.fixture.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import {
  readRuntimeExecutionPrincipal,
  runtimeExecutionActor,
} from "../src/daemon-host/runtime-execution-credential.ts";
import { acquireWorkspaceLock } from "../src/daemon-host/repo-cell-lock.ts";
import {
  policyTestCenter,
  provisionPolicyTestRepository,
  refreshPolicyTestRepository,
  revokeTestPolicyActions,
} from "./keycloak-policy.fixtures.ts";

const submitPreWriteTimeoutMs = process.platform === "win32" ? 120_000 : 20_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function preparationFixture(t: test.TestContext, phase: "fetch" | "risk", submitted = false) {
  const f = await fixture(false, false, false, true, false, {
    autoSubmit: false,
    openCell: async (input) => {
      const previous = process.env.GIT_TRACE;
      process.env.GIT_TRACE = path.join(input.rootDir, "submit-git.trace");
      try {
        return await openGoldenBootstrappedRepoCell(input);
      } finally {
        if (previous === undefined) delete process.env.GIT_TRACE;
        else process.env.GIT_TRACE = previous;
      }
    },
    create: { presetId: "standard-task", riskTier: "low" },
  });
  t.after(() => f.close());
  await f.cell().settlePendingMaterialization("pre-write fixture");
  const worktree = path.join(f.root, ".worktrees", taskId),
    remote = path.join(f.root, "origin.git"),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    sockets = new Set<import("node:net").Socket>(),
    server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      entered.resolve();
      void release.promise.then(() => socket.end("continue\n"));
    });
  t.signal.addEventListener("abort", () => release.resolve(), { once: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    release.resolve();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  git(f.root, "clone", "--bare", "--quiet", f.root, remote);
  git(f.root, "remote", "add", "origin", remote);
  git(f.root, "fetch", "--quiet", "origin");
  git(f.root, "remote", "set-head", "origin", "main");
  const file = "packages/daemon/src/prepared-delivery.ts";
  mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
  writeFileSync(path.join(worktree, file), "export const preparedDelivery = 1;\n");
  git(worktree, "add", file);
  git(worktree, "commit", "-qm", "fix: prepared delivery");
  const headSha = git(worktree, "rev-parse", "HEAD"),
    baseSha = git(worktree, "merge-base", "origin/main", headSha),
    helper = path.join(f.root, "preparation-barrier.cjs"),
    captured = path.join(f.root, "risk-input.json");
  writeFileSync(
    helper,
    `const net = require('node:net');\n` +
      `const fs = require('node:fs');\n` +
      `const socket = net.connect(${address.port}, '127.0.0.1');\n` +
      `socket.once('data', () => { socket.end();\n` +
      (phase === "fetch"
        ? `const child = require('node:child_process').spawn('git', ['upload-pack', process.argv[2]], { stdio: 'inherit' });\nchild.once('exit', code => process.exitCode = code);\n`
        : `let body = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => body += chunk);\nprocess.stdin.on('end', () => { fs.writeFileSync(${JSON.stringify(captured)}, body); console.log(JSON.stringify({ schema: 'task-risk-tier-result/v1', minimumTier: 'low', reasons: ['prepared risk'] })); });\n`) +
      `});\n`,
  );
  if (phase === "fetch") git(f.root, "config", "remote.origin.uploadpack", `"${process.execPath}" "${helper}"`);
  else {
    mkdirSync(path.join(f.root, "tools"), { recursive: true });
    writeFileSync(
      path.join(f.root, "tools", "task-risk-manifest.json"),
      JSON.stringify({
        schema: "task-risk-manifest/v1",
        scripts: [{ id: "barrier", command: [process.execPath, helper] }],
      }),
    );
  }
  writeFileSync(
    path.join(f.root, "harness", f.packagePath, "closeout.md"),
    "## Summary\nPrepared delivery.\n## Verification\nPromise barriers.\n" +
      "## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nQueue external reads.\n",
  );
  if (submitted) {
    const manifestPath = path.join(f.root, "tools", "task-risk-manifest.json"),
      manifest = readFileSync(manifestPath, "utf8");
    writeFileSync(manifestPath, JSON.stringify({ schema: "task-risk-manifest/v1", scripts: [] }));
    const receipt = await f.run({ kind: "task-submit", taskId, executionId });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    writeFileSync(manifestPath, manifest);
  }
  return { f, worktree, entered, release, baseSha, headSha, file, captured };
}

for (const [phase, mode] of [
  ["fetch", "submit"],
  ["risk", "submit"],
  ["fetch", "settle"],
  ["risk", "settle-rejoin"],
] as const) {
  test(`an unrelated write commits while ${mode} awaits ${phase}`, { timeout: submitPreWriteTimeoutMs }, async (t) => {
    const { f, entered, release, baseSha, headSha, file, captured } = await preparationFixture(t, phase);
    if (mode === "settle-rejoin") assert.equal((await f.run({ kind: "task-release", taskId })).outcome, "applied");
    let returned = false;
    const submitting = f
      .run({ kind: mode === "submit" ? "task-submit" : "task-settle", taskId, executionId })
      .then((receipt) => {
        returned = true;
        return receipt;
      });
    try {
      await entered.promise;
      assert.equal(
        f.events().some((event) => event.type === "execution_submitted"),
        false,
      );
      const unrelated = await f.run({
        kind: "fact-record",
        statement: "An unrelated write while submit prepares its delivery.",
        evidenceSource: "README.md",
        confidence: "high",
        memoryClass: "episodic",
        memoryTags: [],
      });
      assert.equal(unrelated.outcome, "applied", JSON.stringify(unrelated));
      assert.equal(returned, false);
      console.log(`[pre-write-barrier:${mode}:${phase}] unrelated=applied submit=pending`);
    } finally {
      release.resolve();
      const receipt = await submitting;
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const submitted = f.events().findLast((event) => event.type === "execution_submitted");
      assert.ok(submitted?.type === "execution_submitted");
      const submission = submitted.payload.execution.submission!;
      assert.equal(submission.commitSha, headSha);
      assert.deepEqual(submission.changedFiles, [file]);
      assert.deepEqual(submission.productionDelta, {
        baseSha,
        added: 1,
        deleted: 0,
        changed: [{ filePath: file, module: "daemon", added: 1, deleted: 0 }],
        unclassified: [],
      });
      assert.equal(submission.riskTierAssessment?.effectiveTier, "low");
      if (phase === "risk") {
        const input = JSON.parse(readFileSync(captured, "utf8"));
        assert.equal(input.delivery.baseSha, baseSha);
        assert.equal(input.delivery.headSha, headSha);
        assert.equal(input.delivery.files.length, 1);
        assert.equal(input.delivery.files[0].path, file);
        assert.match(input.delivery.files[0].patch, /\+export const preparedDelivery = 1;/u);
        assert.deepEqual(submission.riskTierAssessment?.reasons, ["barrier: prepared risk"]);
      }
    }
  });
}

test(
  "review dispatch diagnostics can settle while a submission is prepared",
  { timeout: submitPreWriteTimeoutMs },
  async (t) => {
    const { f, entered, release } = await preparationFixture(t, "risk", true),
      submitting = f.run({ kind: "task-submit", taskId, executionId });
    try {
      await entered.promise;
      const changed = await f.run({
        kind: "task-amend",
        taskId,
        patches: [
          {
            field: "reviewDispatchFailure",
            value: JSON.stringify({
              executionId,
              dispatchKey: "review-diagnostic",
              code: "runtime_spawn_failed",
              message: "Reviewer runtime unavailable.",
              failedAt: new Date().toISOString(),
            }),
          },
        ],
      });
      assert.equal(changed.outcome, "applied", JSON.stringify(changed));
      release.resolve();
      const receipt = await submitting;
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    } finally {
      release.resolve();
      await submitting;
    }
  },
);

for (const drift of ["head", "default-ref", "path-reviewers", "task-title", "lease"] as const) {
  test(
    `a changed ${drift} rejects prepared submission before accepting documents`,
    { timeout: submitPreWriteTimeoutMs },
    async (t) => {
      const { f, worktree, entered, release, headSha } = await preparationFixture(t, "risk", drift === "task-title"),
        priorSubmissions = f.events().filter((event) => event.type === "execution_submitted").length,
        submitting = f.run({ kind: "task-submit", taskId, executionId });
      try {
        await entered.promise;
        if (drift === "head") {
          writeFileSync(path.join(worktree, "later.txt"), "Moved during preparation.\n");
          git(worktree, "add", "later.txt");
          git(worktree, "commit", "-qm", "fix: move delivery head");
        } else if (drift === "default-ref") {
          git(f.root, "update-ref", "refs/remotes/origin/main", headSha);
        } else if (drift === "path-reviewers") {
          const settings = await f.cell().read("repo.settings.read", {}, principal),
            changed = await f.cell().run(
              {
                kind: "settings-update",
                reviewPathReviewers: ["data-migration packages/daemon/src/"],
                expectedVersion: settings.revision,
              },
              principal,
            );
          assert.equal(changed.outcome, "applied", JSON.stringify(changed));
        } else if (drift === "task-title") {
          const changed = await f.run({
            kind: "task-amend",
            taskId,
            patches: [{ field: "title", value: "Changed during preparation" }],
          });
          assert.equal(changed.outcome, "applied", JSON.stringify(changed));
        } else {
          assert.equal((await f.run({ kind: "task-release", taskId })).outcome, "applied");
        }
        const before = f.events().filter((event) => event.type === "documents_written").length;
        release.resolve();
        const receipt = await submitting;
        assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
        assert.equal(f.events().filter((event) => event.type === "execution_submitted").length, priorSubmissions);
        assert.equal(f.events().filter((event) => event.type === "documents_written").length, before);
        if (drift !== "lease")
          assert.match(String(receipt.rejectionExplanation), /changed during submission preparation; retry/u);
        console.log(`[prepared-drift:${drift}] rejected=${receipt.code} document-events=0`);
      } finally {
        release.resolve();
        await submitting;
      }
    },
  );
}

test(
  "a mismatched lease refuses submit with zero Git children and document events",
  { timeout: submitPreWriteTimeoutMs },
  async (t) => {
    const { f } = await preparationFixture(t, "fetch"),
      trace = path.join(f.root, "submit-git.trace"),
      before = f.events().filter((event) => event.type === "documents_written").length;
    assert.match(readFileSync(trace, "utf8"), /built-in: git/u, "the observer has recorded actual Git processes");
    writeFileSync(trace, "");
    const receipt = await f
      .cell()
      .run(
        { kind: "task-submit", taskId, executionId },
        { ...owner, actor: { ...owner.actor, executor: { kind: "agent", id: "foreign-lease-holder" } } },
      );
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    assert.equal(readFileSync(trace, "utf8").trim(), "");
    assert.equal(f.events().filter((event) => event.type === "documents_written").length, before);
    console.log(`[submit-preflight:lease] git=0 document-events=0 code=${receipt.code}`);
  },
);

test("a prepared assessment is refused when its manifest changes", { timeout: submitPreWriteTimeoutMs }, async (t) => {
  const { f, entered, release } = await preparationFixture(t, "risk"),
    submitting = f.run({ kind: "task-submit", taskId, executionId });
  try {
    await entered.promise;
    writeFileSync(
      path.join(f.root, "tools", "task-risk-manifest.json"),
      JSON.stringify({ schema: "task-risk-manifest/v1", scripts: [] }),
    );
    release.resolve();
    const rejected = await submitting;
    assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
    assert.equal(rejected.code, "invalid_transition");
    assert.match(String(rejected.rejectionExplanation), /Risk manifest changed during submission preparation/u);
    assert.equal(
      f.events().some((event) => event.type === "execution_submitted"),
      false,
    );
  } finally {
    release.resolve();
    await submitting;
  }
});

test(
  "an unrelated default-branch advance keeps the prepared comparison cut",
  { timeout: submitPreWriteTimeoutMs },
  async (t) => {
    const { f, entered, release, baseSha, headSha } = await preparationFixture(t, "risk"),
      submitting = f.run({ kind: "task-submit", taskId, executionId });
    try {
      await entered.promise;
      git(f.root, "commit", "--allow-empty", "-qm", "test: unrelated default advance");
      const nextDefault = git(f.root, "rev-parse", "HEAD");
      assert.equal(git(f.root, "merge-base", nextDefault, headSha), baseSha);
      git(f.root, "update-ref", "refs/remotes/origin/main", nextDefault);
      release.resolve();
      const accepted = await submitting;
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      const event = f.events().findLast((event) => event.type === "execution_submitted");
      assert.ok(event?.type === "execution_submitted");
      assert.equal(event.payload.execution.submission?.productionDelta?.baseSha, baseSha);
    } finally {
      release.resolve();
      await submitting;
    }
  },
);

// --- Consolidated from submit-publication-review.integration.test.ts ---

async function openPublicationCell(input: Parameters<typeof openRepoWriterCell>[0]) {
  provisionPolicyTestRepository(input.repoId);
  cloneGoldenSqliteStoreFiles(input.rootDir, input.repoId, { variant: "basic" });
  const fence = fixtureFence(input.repoId, input.rootDir, path.join(input.rootDir, ".harness", "writer-epochs"));
  await settleSettingsEvent({
    ...input,
    writerEpochFence: fence,
    runtimeInstances: input.runtimeInstances?.(),
  });
  return openRepoWriterCell(
    { authorizationCenter: policyTestCenter, ...input, defaultWriterEpochFence: fence },
    await acquireWorkspaceLock(input.rootDir),
  );
}

async function publicationFixture(
  context: test.TestContext,
  prepareDaemonGitEnvironment?: Parameters<typeof openRepoWriterCell>[0]["prepareDaemonGitEnvironment"],
) {
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    openCell: (input) => openPublicationCell({ ...input, prepareDaemonGitEnvironment }),
    create: { presetId: "standard-task" },
  });
  context.after(() => f.close());
  await f.install();
  const remote = path.join(f.root, "origin.git"),
    worktree = path.join(f.root, ".worktrees", taskId);
  git(f.root, "init", "--bare", "-q", "--initial-branch=main", remote);
  git(f.root, "remote", "add", "origin", `file://${remote}`);
  // Declare hosting while every Git operation stays inside this isolated fixture.
  await f.cell().settlePendingMaterialization("hosting fixture settings");
  const configPath = path.join(f.root, "harness", "harness.yaml");
  writeFileSync(
    configPath,
    readFileSync(configPath, "utf8").replace(
      "settings:\n",
      "settings:\n  hosting:\n    provider: github\n    host: github.com\n",
    ),
  );
  git(f.root, "push", "-q", "origin", "main:main");
  git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);
  const previous = git(remote, "rev-parse", `refs/heads/${taskId}`),
    order: string[] = [];
  let prHead = previous,
    prExists = false,
    prBody = "",
    failHosting = false,
    stalePrHead = false,
    cuts = 0,
    publicationBarrier: (() => Promise<void>) | undefined;
  const priorToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "fixture-hosting-token";
  context.after(() => {
    if (priorToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = priorToken;
  });
  const fetchBeforeMock = globalThis.fetch;
  context.mock.method(globalThis, "fetch", async (_url: string | URL, options: RequestInit = {}) => {
    if (!String(_url).startsWith("https://api.github.com/")) return fetchBeforeMock(_url, options);
    await publicationBarrier?.();
    const method = options.method ?? "GET";
    if (failHosting) return Response.json({ message: "unavailable" }, { status: 503 });
    if (!String(_url).includes("/pulls")) return Response.json({ default_branch: "main" });
    prHead = stalePrHead ? previous : git(remote, "rev-parse", `refs/heads/${taskId}`);
    order.push(`hosting:${method}:${prHead}`);
    if (typeof options.body === "string") {
      const patch = JSON.parse(options.body);
      if (typeof patch.body === "string") prBody = patch.body;
    }
    const pr = { body: prBody, number: 42, html_url: "https://github.com/acme/repo/pull/42", head: { sha: prHead } };
    if (method === "GET" && !String(_url).endsWith("/42")) return Response.json(prExists ? [pr] : []);
    prExists = true;
    return Response.json(pr);
  });
  f.launches.push = (...launches: (typeof f.launches)[number][]) => {
    const submitted = f.events().findLast((event) => event.type === "execution_submitted");
    if (!submitted) return Array.prototype.push.apply(f.launches, launches);
    assert.ok(submitted.type === "execution_submitted");
    const frozen = submitted.payload.execution.submission!.commitSha;
    order.push(`review:${prHead}`);
    console.log(
      "[review-launch-head]",
      JSON.stringify({ frozen, branchHead: git(remote, "rev-parse", `refs/heads/${taskId}`), prHead }),
    );
    assert.equal(
      git(remote, "rev-parse", `refs/heads/${taskId}`),
      frozen,
      "review starts after the frozen branch lands",
    );
    assert.equal(prHead, frozen, "the PR head observed at reviewer launch equals the frozen delivery");
    return Array.prototype.push.apply(f.launches, launches);
  };
  const cut = () => {
    writeFileSync(path.join(worktree, "delivery.txt"), `${++cuts} next delivery\n`);
    git(worktree, "add", "delivery.txt");
    git(worktree, "commit", "-qm", "fix: frozen delivery");
    return git(worktree, "rev-parse", "HEAD");
  };
  const writeCloseout = () => {
    writeFileSync(
      path.join(f.root, "harness", f.packagePath, "closeout.md"),
      "# Closeout\n\n## Summary\n\nPublish before review.\n\n## What Changed\n\n- Added delivery.txt.\n\n## Verification\n\nDirected tests.\n\n" +
        "## 摘要\n\n先推送后评审。\n\n## 验证\n\n定向测试。\n",
    );
  };
  const submit = (amend = false, extra: Record<string, unknown> = {}) => {
    writeCloseout();
    return f.run({
      kind: "task-submit",
      taskId,
      executionId,
      ...(amend ? { amend: true } : {}),
      ...extra,
    });
  };
  return {
    f,
    order,
    previous,
    remote,
    prBody: () => prBody,
    cut,
    submit,
    writeCloseout,
    pausePublication: (barrier: (() => Promise<void>) | undefined) => {
      publicationBarrier = barrier;
    },
    failHosting: (value = true) => {
      failHosting = value;
    },
    stalePrHead: () => {
      stalePrHead = true;
    },
    failPush: () => git(f.root, "config", "remote.origin.pushurl", `file://${f.root}/missing.git`),
  };
}

test(
  "submit publishes the frozen delivery and PR head before automatic review starts",
  { timeout: 20_000 },
  async (context) => {
    const { f, order, previous, cut, submit } = await publicationFixture(context),
      frozen = cut(),
      receipt = await submit();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.notEqual(frozen, previous);
    assert.equal(f.launches.length, 1, JSON.stringify(receipt));
    assert.equal(order.at(-1), `review:${frozen}`, JSON.stringify(order));
    const resumed = await submit();
    assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
    assert.equal(f.launches.length, 1, "resuming the cut does not launch a second reviewer");
    const amendedHead = cut(),
      amended = await submit(true);
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    assert.equal(f.launches.length, 2, JSON.stringify(amended));
    assert.equal(order.at(-1), `review:${amendedHead}`);
    console.log("[publication-order]", JSON.stringify(order));
  },
);

test(
  "a publication failure keeps the cut frozen without launching an inevitable failing review",
  { timeout: 20_000 },
  async (context) => {
    const { f, cut, submit, failHosting } = await publicationFixture(context),
      frozen = cut();
    failHosting();
    const receipt = await submit();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(f.launches.length, 0, "no reviewer starts before PR publication is confirmed");
    const submitted = f.events().findLast((event) => event.type === "execution_submitted");
    assert.ok(submitted?.type === "execution_submitted");
    assert.equal(submitted.payload.execution.submission!.commitSha, frozen);
    assert.match(JSON.stringify(receipt), /publication|publish/iu);
    assert.match(JSON.stringify(receipt.warnings), /ha task submit task-completion-review --amend/u);
    failHosting(false);
    const resumed = await submit(true);
    assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
    assert.equal(f.launches.length, 1, "explicit resumption publishes the same cut and dispatches once");
    console.log("[publication-recovery-order]", JSON.stringify(frozen));
  },
);

test(
  "submit and subsequent task push publish the frozen commit when worker HEAD has advanced",
  { timeout: 20_000 },
  async (context) => {
    const { f, cut, submit, order } = await publicationFixture(context),
      frozen = cut(),
      submitted = await submit(),
      later = cut();
    assert.notEqual(frozen, later);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    assert.equal(f.launches.length, 1, JSON.stringify(submitted));
    assert.equal(order.at(-1), `review:${frozen}`);
    const pushed = await f.run({ kind: "task-push", taskId });
    assert.equal(pushed.outcome, "applied", JSON.stringify(pushed));
    assert.match(pushed.evidence, new RegExp(frozen, "u"));
    assert.doesNotMatch(pushed.evidence, new RegExp(later, "u"));
  },
);

test(
  "a rejected branch push keeps the frozen cut and does not dispatch a reviewer",
  { timeout: 20_000 },
  async (context) => {
    const { f, cut, submit, failPush } = await publicationFixture(context);
    cut();
    failPush();
    const receipt = await submit();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(f.launches.length, 0);
    assert.match(JSON.stringify(receipt), /delivery_publish_failed/u);
  },
);

test(
  "a stale hosting PR head blocks automatic review after a successful branch push",
  { timeout: 20_000 },
  async (context) => {
    const { f, cut, submit, stalePrHead } = await publicationFixture(context);
    cut();
    stalePrHead();
    const receipt = await submit();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(f.launches.length, 0);
    assert.match(JSON.stringify(receipt), /PR head.*does not match the frozen delivery/u);
  },
);

test("queued reviewer authorization preserves the failed step and warning", { timeout: 20_000 }, async (context) => {
  const { f, cut, submit } = await publicationFixture(context);
  cut();
  revokeTestPolicyActions(owner.actor.principal.personId, "completion-review", ["runtime-spawn"]);
  context.after(() => refreshPolicyTestRepository("completion-review"));
  const receipt = await submit();
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  assert.equal(f.launches.length, 0);
  assert.match(JSON.stringify(receipt.warnings), /dispatch failed: authorization_denied:/u);
  assert.match(JSON.stringify((receipt as Record<string, unknown>).steps), /review_dispatch_failed/u);
  assert.ok(f.events().some((event) => event.type === "execution_submitted"));
});

for (const mode of ["ordinary", "amend", "docChanges", "resume", "settle"] as const) {
  test(
    `a frozen ${mode} submit releases the write queue while PR publication is pending`,
    { timeout: 30_000 },
    async (context) => {
      const { f, cut, submit, writeCloseout, pausePublication } = await publicationFixture(context),
        entered = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      context.signal.addEventListener("abort", () => release.resolve(), { once: true });
      cut();
      if (mode === "resume" || mode === "amend") {
        assert.equal((await submit()).outcome, "applied");
        if (mode === "amend") cut();
      }
      const extra: Record<string, unknown> = mode === "settle" ? { kind: "task-settle" } : {};
      if (mode === "docChanges") {
        writeCloseout();
        assert.equal((await f.run({ kind: "doc-submit", paths: [`${f.packagePath}/closeout.md`] })).outcome, "applied");
        const artifact = `${f.packagePath}/artifacts/carried.md`,
          body = "Carried submission evidence.\n",
          ref = "doc-sync-claims/0123456789abcdef0123456789abcdef",
          claim = path.join(f.root, ".harness", ref);
        mkdirSync(path.dirname(claim), { recursive: true });
        writeFileSync(claim, body);
        extra.docChanges = [
          {
            path: artifact,
            baseBlobSha256: null,
            policyId: classifyTextualArtifactPath(artifact)!.policyId,
            candidate: { ref, sha256: sha256Text(body), size: Buffer.byteLength(body), mediaType: "text/markdown" },
          },
        ];
      }
      pausePublication(async () => {
        entered.resolve();
        await release.promise;
      });
      const launches = f.launches.length;
      let returned = false;
      const submitting = submit(mode === "amend", extra).then((receipt) => {
        returned = true;
        return receipt;
      });
      try {
        await entered.promise;
        assert.ok(f.events().some((event) => event.type === "execution_submitted"));
        const unrelated = await f.run({
          kind: "fact-record",
          statement: "An unrelated canonical write during publication.",
          evidenceSource: "README.md",
          confidence: "high",
          memoryClass: "episodic",
          memoryTags: [],
        });
        assert.equal(unrelated.outcome, "applied", JSON.stringify(unrelated));
        assert.equal(returned, false, "submit still awaits the full synchronous receipt");
        assert.equal(f.launches.length, launches, "publication has not been released");
        console.log(`[publication-barrier:${mode}] unrelated=applied submit=pending`);
      } finally {
        pausePublication(undefined);
        release.resolve();
        const receipt = await submitting,
          steps = (receipt as Record<string, unknown>).steps;
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        assert.ok(Array.isArray(steps) && steps.length > 0, JSON.stringify(receipt));
        if (mode !== "docChanges") assert.ok((receipt as Record<string, unknown>).riskTierAssessment);
      }
    },
  );
}

test("concurrent resumes publish one frozen cut and hold one review dispatch", { timeout: 30_000 }, async (context) => {
  const { f, cut, submit, pausePublication } = await publicationFixture(context),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  context.signal.addEventListener("abort", () => release.resolve(), { once: true });
  cut();
  pausePublication(async () => {
    entered.resolve();
    await release.promise;
  });
  const first = submit();
  await entered.promise;
  const resumed = submit();
  try {
    const unrelated = await f.run({
      kind: "fact-record",
      statement: "Both submits have entered the writer while publication is pending.",
      evidenceSource: "README.md",
      confidence: "high",
      memoryClass: "episodic",
      memoryTags: [],
    });
    assert.equal(unrelated.outcome, "applied", JSON.stringify(unrelated));
    assert.equal(f.launches.length, 0);
    assert.equal(f.events().filter((event) => event.type === "execution_submitted").length, 1);
  } finally {
    pausePublication(undefined);
    release.resolve();
    const receipts = await Promise.all([first, resumed]);
    for (const receipt of receipts) assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(f.launches.length, 1, "queued admission deduplicates the shared cut after concurrent preparation");
    assert.ok(receipts.some((receipt) => /no new reviewer was dispatched/u.test(JSON.stringify(receipt.warnings))));
  }
});

async function startPublicationWorker(f: Awaited<ReturnType<typeof fixture>>) {
  assert.equal(
    (await f.run({ kind: "task-release", taskId, reason: "Hand off to the runtime worker." })).outcome,
    "applied",
  );
  const spawned = await f.cell().spawnRuntime(
    {
      agentId: "closeout-reviewer",
      role: "worker",
      taskId,
      dispatchKey: "publication-worker",
      prompt: "Implement this task.",
    },
    principal,
  );
  assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
  const shown = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence)),
    workerExecutionId = String(shown.lease.executionId),
    runtimeSessionId = String(spawned.runtimeSessionId),
    executor = { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` };
  assert.deepEqual(shown.lease.actor.executor, executor);
  return { workerExecutionId, runtimeSessionId, executor, dispatchId: String(spawned.dispatchId) };
}

for (const mode of ["ordinary", "docChanges", "settle"] as const) {
  test(
    `a CLI runtime worker ${mode} submit dispatches review after releasing its lease`,
    { timeout: 30_000 },
    async (context) => {
      const { f, cut, writeCloseout } = await publicationFixture(context),
        worker = await startPublicationWorker(f);
      cut();
      writeCloseout();
      const extra: Record<string, unknown> = {};
      if (mode === "docChanges") {
        assert.equal((await f.run({ kind: "doc-submit", paths: [`${f.packagePath}/closeout.md`] })).outcome, "applied");
        const body = "Carried worker evidence.\n",
          ref = "doc-sync-claims/abcdef0123456789abcdef0123456789ab";
        mkdirSync(path.join(f.root, ".harness", "doc-sync-claims"), { recursive: true });
        writeFileSync(path.join(f.root, ".harness", ref), body);
        const artifact = `${f.packagePath}/artifacts/worker.md`;
        extra.docChanges = [
          {
            path: artifact,
            baseBlobSha256: null,
            policyId: classifyTextualArtifactPath(artifact)!.policyId,
            candidate: { ref, sha256: sha256Text(body), size: Buffer.byteLength(body), mediaType: "text/markdown" },
          },
        ];
      }
      const receipt = await f.cell().run(
        {
          kind: mode === "settle" ? "task-settle" : "task-submit",
          taskId,
          executionId: worker.workerExecutionId,
          executor: worker.executor,
          ...extra,
        },
        principal,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const shown = JSON.parse(String((await f.run({ kind: "task-show", taskId })).evidence));
      assert.equal(shown.lease, null, "the implementation lease is released by durable submission");
      assert.equal(
        f.events().filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer")
          .length,
        1,
        JSON.stringify(receipt),
      );
      assert.doesNotMatch(JSON.stringify(receipt), /executor_binding_invalid/u);
    },
  );
}

test(
  "a delayed older publication cannot replace an amended branch or PR facts",
  { timeout: 30_000 },
  async (context) => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    context.signal.addEventListener("abort", () => release.resolve(), { once: true });
    let preparations = 0;
    const { f, cut, remote, writeCloseout, prBody } = await publicationFixture(context, async () => {
        if (++preparations === 1) {
          entered.resolve();
          await release.promise;
        }
        return { GH_TOKEN: "fixture-hosting-token" };
      }),
      worker = await startPublicationWorker(f),
      executionPrincipal = await readRuntimeExecutionPrincipal(await policyTestCenter(), worker.dispatchId),
      binding = {
        ...principal,
        actor: runtimeExecutionActor(executionPrincipal),
        executionPrincipal,
      };
    const older = cut();
    writeCloseout();
    const submit = (amend = false) =>
      f.cell().run(
        {
          kind: "task-submit",
          taskId,
          executionId: worker.workerExecutionId,
          executor: worker.executor,
          ...(amend ? { amend: true } : {}),
        },
        amend ? principal : binding,
      );
    const first = submit();
    try {
      await Promise.race([
        entered.promise,
        first.then((receipt) =>
          assert.fail(`Submission never reached credential preparation: ${JSON.stringify(receipt)}`),
        ),
      ]);
      const newer = cut(),
        amended = await submit(true);
      assert.equal(amended.outcome, "applied", JSON.stringify(amended));
      assert.equal(git(remote, "rev-parse", `refs/heads/${taskId}`), newer);
      assert.ok(prBody().includes(newer));
      release.resolve();
      assert.equal((await first).outcome, "applied");
      assert.equal(
        git(remote, "rev-parse", `refs/heads/${taskId}`),
        newer,
        "older cut cannot roll the amended branch back",
      );
      assert.ok(prBody().includes(newer), "PR facts retain the newer cut");
      assert.ok(!prBody().includes(older), "older renderer cannot replace amended PR facts");
    } finally {
      release.resolve();
      await first;
    }
  },
);
