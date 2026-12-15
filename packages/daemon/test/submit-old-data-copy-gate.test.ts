// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { completionSnapshot } from "../../kernel/test/domain/completion.fixtures.ts";
import { submitTask } from "../src/daemon-host/repo-cell-submit.ts";
import { readCloseoutSubmission } from "./closeout-submission.fixture.ts";
import { prepareSubmissionDelivery } from "../src/daemon-host/submission-delivery.ts";
import { preparedSubmission } from "../src/daemon-host/submission-preparation.ts";
import { runSubmitPreflight } from "../src/daemon-host/submission-preflight.ts";
import {
  isFullOldDataCopyPath,
  judgeOldDataCopyReceipt,
  oldDataCopyCommand,
  oldDataCopyReceiptPath,
  requiredOldDataCopyTier,
} from "../src/daemon-host/submit-old-data-copy.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const packagePath = "tasks/task-1",
  receiptPath = oldDataCopyReceiptPath(packagePath),
  closeoutBody =
    "## Summary\nReport delivered.\n## Verification\nChecked.\n## Residual Risk\nNone.\n" +
    "## Same Mechanism Elsewhere\nChecked.\n",
  actor = { principal: { personId: "owner" }, executor: { kind: "runtime", id: "execution-1" } };

interface FixtureOptions {
  readonly pathReviewers: readonly string[];
  readonly changedPath?: string;
}

function receiptFor(headCommit: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: "old-data-copy-evidence/v1",
    at: "2026-11-08T00:00:00.000Z",
    ok: true,
    build: { headCommit },
    attach: { outcome: "terminal-record", record: { event: "repo_attach_completed" } },
    failures: [],
    ...overrides,
  });
}

function fixture(t: TestContext, options: FixtureOptions) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-old-data-copy-submit-")),
    git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim(),
    put = (file: string, body: string) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), body);
    };
  t.after(() => removeTempRepository(root));
  cloneGoldenGitRepo(root, { variant: "basic" });
  git("config", "commit.gpgsign", "false");
  put(".gitignore", "/harness/\n");
  git("add", ".");
  git("commit", "-qm", "test: base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "task-1");
  put(options.changedPath ?? "packages/storage/src/store/schema.ts", "export const schema = 1;\n");
  git("add", ".");
  git("commit", "-qm", "test: delivery");
  const head = git("rev-parse", "HEAD"),
    blobOf = (text: string) => createHash("sha256").update(text).digest("hex"),
    acceptedRevision = 7,
    documents = new Map<string, string>([
      [`${packagePath}/closeout.md`, closeoutBody],
      [
        `${packagePath}/task-contract.json`,
        JSON.stringify({ documents: [{ slot: "task.closeout", path: "closeout.md" }] }),
      ],
    ]),
    snapshot = {
      task: {
        schema: "task/v2",
        taskId: "task-1",
        taskClass: "standard",
        status: "active",
        currentNode: "implementation",
        iteration: 0,
        createdBy: actor,
        completionGateIds: [],
        presetSnapshotDigest: completionSnapshot.digest,
        metadata: { presetId: "standard-task", riskTier: "medium" },
      },
      reviews: [],
      executions: [
        {
          schema: "execution/v1",
          executionId: "execution-1",
          taskId: "task-1",
          iteration: 0,
          state: "active",
          actor,
          deliveryBaseline: { kind: "commit", commitSha: base },
        },
      ],
      lease: {
        phase: "held",
        taskId: "task-1",
        executionId: "execution-1",
        actor,
        source: { kind: "node", nodeId: "node-1" },
      },
    } as unknown as Parameters<typeof readCloseoutSubmission>[3],
    settings = { gates: [], review: { pathReviewers: options.pathReviewers } },
    cell = {
      rootDir: root,
      cellCodedError: (code: string, text: string) => Object.assign(new Error(text), { code }),
      store: {
        readEventAtRevision: (revision: number) => {
          const body = documents.get(receiptPath);
          return revision === acceptedRevision && body !== undefined
            ? {
                schema: "doc-event/v1",
                workspaceRevision: acceptedRevision,
                opId: "accepted-receipt",
                payload: { changes: [{ path: receiptPath, candidate: { sha256: blobOf(body) } }] },
              }
            : null;
        },
        readContentBlob: (blobSha256: string) => {
          const body = documents.get(receiptPath);
          return body !== undefined && blobOf(body) === blobSha256 ? Buffer.from(body) : null;
        },
        readContentBlobSize: () => documents.get(receiptPath)?.length ?? 0,
      },
      settings: { readRepository: () => settings },
      projection: {
        // The receipt is an accepted package artifact like any other, so the submission freezes
        // its anchor before the gate reads the same accepted document.
        readDocuments: () => {
          const body = documents.get(receiptPath);
          return {
            status: "ready",
            watermark: 1,
            sourceRevision: 1,
            documents:
              body === undefined
                ? []
                : [
                    {
                      path: receiptPath,
                      blobSha256: blobOf(body),
                      size: body.length,
                      mediaType: "application/json",
                      policyId: "opaque-textual/v1",
                    },
                  ],
          };
        },
        read: () => ({ snapshot, packagePath }),
        readPresetSnapshot: () => ({
          snapshot: { ...completionSnapshot, profile: { outputShape: "repository-diff" } },
        }),
        readRuntimeDispatchesByTaskExecution: () => [],
        readDocument: (target: string) => {
          const body = documents.get(target);
          return {
            document:
              body === undefined ? null : { body, workspaceRevision: acceptedRevision, blobSha256: blobOf(body) },
          };
        },
      },
      // The real submit entry's short circuits: fewer than one cut would fall back to the
      // lifecycle path, so the fixture exposes exactly one frozen cut to select.
      service: { read: async () => ({ snapshot, packagePath }) },
      rejected: (opId: string, code: string) => ({ outcome: "op_rejected", opId, code }),
      operationId: () => "op-old-data-copy",
      input: { repoId: "repo" },
      requiredCellText: (value: unknown, name: string) => {
        if (typeof value === "string" && value) return value;
        throw new Error(`${name} is required.`);
      },
    };
  return {
    head,
    base,
    cell,
    setReceipt: (body: string | null) => {
      if (body === null) documents.delete(receiptPath);
      else documents.set(receiptPath, body);
    },
    derive: (bodyOverrides?: ReadonlyMap<string, string>) =>
      readCloseoutSubmission(
        cell as unknown as Parameters<typeof readCloseoutSubmission>[0],
        "task-1",
        "execution-1",
        snapshot,
        bodyOverrides,
        head,
        "local",
      ),
    submit: async () => {
      const delivery = await prepareSubmissionDelivery(
        cell as unknown as Parameters<typeof prepareSubmissionDelivery>[0],
        "task-1",
        "execution-1",
        snapshot,
        head,
        { kind: "node", nodeId: "node-1" },
      );
      return submitTask(
        cell as unknown as Parameters<typeof submitTask>[0],
        {
          kind: "task-submit",
          taskId: "task-1",
          commitSha: head,
          [preparedSubmission]: { delivery, assertCurrent: delivery.assertCurrent },
        },
        { actor, source: { kind: "node", nodeId: "node-1" } } as unknown as Parameters<typeof submitTask>[2],
      );
    },
  };
}

async function rejection(
  promise: Promise<{ readonly ok: boolean; readonly error?: Error }>,
): Promise<Error & { code?: string; nextAction?: string }> {
  try {
    const result = await promise;
    if (result.ok === false && result.error) return result.error as Error & { code?: string; nextAction?: string };
  } catch (error) {
    return error as Error & { code?: string; nextAction?: string };
  }
  assert.fail("expected the submission to be refused");
}

test("submit refuses a migration-surface cut with no old-data-copy receipt and names the command", async (t) => {
  const { derive, submit, head } = fixture(t, {
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  const error = await rejection(derive());
  assert.equal(error.code, "invalid_submission");
  assert.match(error.message, /touches the data-migration review surface/u);
  assert.ok(error.message.includes(`harness/${receiptPath}`), error.message);
  assert.match(error.message, new RegExp(head, "u"));
  assert.equal(
    error.nextAction,
    `node tools/old-data-copy-evidence.mjs --tier golden --build . --out harness/${packagePath}/artifacts/old-data-copy-evidence`,
  );
  // The same refusal reaches the real submit entry, not only its derivation.
  const submitted = await submit();
  assert.equal(submitted.code, "document_invalid");
  assert.match(String(submitted.rejectionExplanation), /requires a real old-data-copy receipt/u);
  assert.equal(submitted.next?.[0]?.action, error.nextAction);
});

test("submit refuses a receipt bound to an earlier cut", async (t) => {
  const { base, head, derive, setReceipt } = fixture(t, {
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  setReceipt(receiptFor(base));
  const error = await rejection(derive());
  assert.equal(error.code, "invalid_submission");
  assert.match(error.message, new RegExp(`is bound to cut ${base}, not the submitted cut ${head}`, "u"));
});

test("submit refuses a receipt that recorded failures", async (t) => {
  const { head, derive, setReceipt } = fixture(t, {
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  setReceipt(receiptFor(head, { ok: false, failures: [{ phase: "cold-rebuild", message: "watermark mismatch" }] }));
  const error = await rejection(derive());
  assert.match(error.message, /records 1 failure\(s\): cold-rebuild/u);
});

test("submit accepts a receipt bound to the submitted cut with no failures", async (t) => {
  const { head, derive, setReceipt } = fixture(t, {
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  setReceipt(receiptFor(head));
  const result = await derive();
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  assert.equal(result.submission.commitSha, head);
  assert.deepEqual(result.submission.riskTierAssessment?.matchedPathReviewers, [
    { agentId: "data-migration", paths: ["packages/storage/src/store/schema.ts"] },
  ]);
});

test("submit refuses a receipt whose failure list is not an array", async (t) => {
  const { head, derive, setReceipt } = fixture(t, {
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  const truncated = JSON.parse(receiptFor(head)) as Record<string, unknown>;
  delete truncated.failures;
  setReceipt(JSON.stringify(truncated));
  const error = await rejection(derive());
  assert.equal(error.code, "invalid_submission");
  assert.match(error.message, /does not record a failures array/u);
});

test("a receipt carried in the same submit satisfies the gate before the ledger accepts it", async (t) => {
  const { head, derive } = fixture(t, {
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  const result = await derive(new Map([[receiptPath, receiptFor(head)]]));
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
});

test("submit does not require a receipt when the cut misses the data-migration lane", async (t) => {
  const { derive } = fixture(t, {
    pathReviewers: ["data-migration packages/kernel/src/domain/"],
  });
  const result = await derive();
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
});

test("submit follows the configured lane, not a hardcoded migration path list", async (t) => {
  const configured = fixture(t, {
    changedPath: "docs/migration-notes.md",
    pathReviewers: ["data-migration docs/migration-notes.md"],
  });
  assert.equal((await rejection(configured.derive())).code, "invalid_submission");
  configured.setReceipt(receiptFor(configured.head));
  const accepted = await configured.derive();
  assert.equal(accepted.ok, true, accepted.ok ? "" : accepted.error.message);
});

test("another reviewer's lane over the same path does not require the data-migration receipt", async (t) => {
  const { derive } = fixture(t, {
    pathReviewers: ["gui-reviewer packages/storage/src/store/"],
  });
  assert.equal((await derive()).ok, true);
});

test("the receipt judge binds the cut and reports a missing failure phase honestly", () => {
  assert.equal(judgeOldDataCopyReceipt(receiptFor("a".repeat(40)), "a".repeat(40)).ok, true);
  assert.match(
    judgeOldDataCopyReceipt(receiptFor("a".repeat(40)), "b".repeat(40)).reason ?? "",
    /not the submitted cut/u,
  );
  assert.match(judgeOldDataCopyReceipt("{", "a".repeat(40)).reason ?? "", /not valid JSON/u);
  const cut = "a".repeat(40),
    missing = JSON.parse(receiptFor(cut)) as Record<string, unknown>;
  delete missing.failures;
  for (const body of [
    JSON.stringify(missing),
    receiptFor(cut, { failures: null }),
    receiptFor(cut, { failures: "none" }),
    receiptFor(cut, { failures: { phase: "cold-rebuild" } }),
  ])
    assert.match(judgeOldDataCopyReceipt(body, cut).reason ?? "", /does not record a failures array/u);
});

test("tiered old-data-copy routing: ordinary cuts accept golden or full; schema-format cuts require full", async (t) => {
  // 1. Ordinary data-migration cut accepts golden, full, and legacy omitted-tier receipts.
  const ordinary = fixture(t, {
    changedPath: "packages/storage/src/store/content-objects.ts",
    pathReviewers: ["data-migration packages/storage/src/store/"],
  });
  for (const body of [
    receiptFor(ordinary.head, { tier: "golden" }),
    receiptFor(ordinary.head, { tier: "full" }),
    receiptFor(ordinary.head),
  ]) {
    ordinary.setReceipt(body);
    const res = await ordinary.derive();
    assert.equal(res.ok, true, res.ok ? "" : res.error.message);
  }

  // 2. Schema-format-changing cut escalates to tier "full": rejects golden, accepts full & legacy.
  const schemaCut = fixture(t, {
    changedPath: "packages/storage/src/projection/projection-schema.ts",
    pathReviewers: ["data-migration packages/storage/src/projection/"],
  });
  const missingErr = await rejection(schemaCut.derive());
  assert.equal(missingErr.code, "invalid_submission");
  assert.match(missingErr.message, /tier "full"/u);
  assert.equal(missingErr.nextAction, oldDataCopyCommand(packagePath, "full"));

  schemaCut.setReceipt(receiptFor(schemaCut.head, { tier: "golden" }));
  const goldenErr = await rejection(schemaCut.derive());
  assert.equal(goldenErr.code, "invalid_submission");
  assert.match(goldenErr.message, /is tier "golden".*requires tier "full"/u);
  assert.equal(goldenErr.nextAction, oldDataCopyCommand(packagePath, "full"));

  schemaCut.setReceipt(receiptFor(schemaCut.head, { tier: "full" }));
  const fullRes = await schemaCut.derive();
  assert.equal(fullRes.ok, true, fullRes.ok ? "" : fullRes.error.message);

  schemaCut.setReceipt(receiptFor(schemaCut.head));
  const legacyRes = await schemaCut.derive();
  assert.equal(legacyRes.ok, true, legacyRes.ok ? "" : legacyRes.error.message);

  // 3. Path classifier and receipt judge edge cases.
  for (const fullPath of [
    "packages/storage/src/projection/projection-schema.ts",
    "packages/storage/src/projection/projection-tables.ts",
    "packages/storage/src/pg/pg-projection-schema.ts",
    "packages/storage/src/store/sqlite-event-store.ts",
    "packages/storage/src/store/attach-migrations.ts",
    "packages/storage/src/migration/sqlite-control.ts",
    "packages\\storage\\src\\projection\\projection-schema.ts",
  ]) {
    assert.equal(isFullOldDataCopyPath(fullPath), true, fullPath);
    assert.equal(requiredOldDataCopyTier([fullPath]), "full", fullPath);
  }
  assert.equal(requiredOldDataCopyTier(["packages/storage/src/immutable-tree-clone.ts"]), "golden");
  assert.equal(
    requiredOldDataCopyTier(
      ["packages/storage/src/store/content-objects.ts"],
      ["packages/storage/src/projection/projection-schema.ts"],
    ),
    "full",
  );

  const cut = "c".repeat(40);
  assert.equal(judgeOldDataCopyReceipt(receiptFor(cut, { tier: "golden" }), cut, "golden").ok, true);
  assert.equal(judgeOldDataCopyReceipt(receiptFor(cut, { tier: "full" }), cut, "golden").ok, true);
  assert.equal(judgeOldDataCopyReceipt(receiptFor(cut), cut, "full").ok, true);
  assert.match(
    judgeOldDataCopyReceipt(receiptFor(cut, { tier: "golden" }), cut, "full").reason ?? "",
    /requires tier "full"/u,
  );
  assert.match(
    judgeOldDataCopyReceipt(receiptFor(cut, { tier: "smoke" }), cut, "golden").reason ?? "",
    /invalid tier/u,
  );
  assert.match(judgeOldDataCopyReceipt(receiptFor(cut, { tier: 1 }), cut, "golden").reason ?? "", /invalid tier/u);
});

// --- Consolidated from submit-preflight.test.ts ---

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const commit = "a".repeat(40);
const format = { script: "checks/style.mjs", files: ["src/**/*.{ts,tsx}"] };

function preflightFixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "submit-preflight-"));
  t.after(() => removeTempRepository(root));
  const write = (file: string, body: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  return {
    root,
    write,
    configure(config: object) {
      write("tools/task-submit-preflight.json", JSON.stringify({ schema: "task-submit-preflight/v1", ...config }));
    },
  };
}

function delivery(root: string, deliverables: readonly string[], changedFiles = deliverables, commitSha = commit) {
  return { repositoryRoot: root, facts: { commitSha, changedFiles, deliverables, outputs: [] } };
}

function codedError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

test("a same-named checker does not opt an undeclared repository into submit preflight", async (t) => {
  const f = preflightFixture(t);
  f.write("tools/check-format.mjs", 'throw new Error("implicit checker ran");\n');
  f.write("tools/check-ts-syntax.mjs", 'throw new Error("implicit syntax checker ran");\n');

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), []);
});

test("a declared but missing checker degrades with a visible warning", async (t) => {
  const f = preflightFixture(t);
  f.configure({ format });

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), [
    "Format preflight skipped: checks/style.mjs is unavailable.",
  ]);
});

test("format preflight rejection carries the declared checker's repair command", async (t) => {
  const f = preflightFixture(t);
  f.configure({ format });
  f.write(
    format.script,
    'console.error("FORMAT_CHECK_FAILED: npx prettier --write src/main.ts"); process.exitCode = 1;\n',
  );

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /FORMAT_CHECK_FAILED: npx prettier --write src\/main\.ts/u,
  });
});

test("non-source changes do not launch the declared checker", async (t) => {
  const f = preflightFixture(t);
  f.configure({ format });
  f.write(format.script, "process.exitCode = 1;\n");

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["README.md"]), codedError), []);
});

test("ledger-only submissions do not read the manifest", async (t) => {
  const f = preflightFixture(t);
  f.write("tools/task-submit-preflight.json", "invalid JSON");

  assert.deepEqual(await runSubmitPreflight(f.root, { repositoryRoot: f.root, facts: null }, codedError), []);
});

test("missing Prettier produces the checker's warning and allows submit", async (t) => {
  const f = preflightFixture(t);
  f.configure({ format });
  f.write(format.script, 'console.warn("Preflight skipped: Local Prettier is unavailable.");\n');

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), [
    "Preflight skipped: Local Prettier is unavailable.",
  ]);
});

test("checker errors carry a diagnostic without claiming a format failure", async (t) => {
  const f = preflightFixture(t);
  f.configure({ format });
  f.write(format.script, 'console.error("Cannot read commit."); process.exitCode = 2;\n');

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), [
    "Format preflight skipped: checks/style.mjs exited 2. Cannot read commit.",
  ]);
});

test("the registered repository controls the checker for a different delivery checkout", async (t) => {
  const center = preflightFixture(t),
    edge = preflightFixture(t);
  center.configure({ format });
  edge.configure({ format: { ...format, script: "checks/edge.mjs" } });
  edge.write(format.script, "process.exitCode = 1;\n");
  edge.write("checks/edge.mjs", "process.exitCode = 1;\n");
  edge.write("delivery-marker", "edge");
  center.write(
    format.script,
    'import assert from "node:assert/strict";\n' +
      'import { readFileSync } from "node:fs";\n' +
      'assert.equal(readFileSync("delivery-marker", "utf8"), "edge");\n' +
      `assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["--commit", commit, "--files", "src/added.ts"])});\n`,
  );

  assert.deepEqual(
    await runSubmitPreflight(
      center.root,
      delivery(edge.root, ["src/added.ts", "README.md"], ["src/added.ts", "README.md", "src/deleted.ts"]),
      codedError,
    ),
    [],
  );
});

test("configured hints match changed and deleted paths when the generator is available", async (t) => {
  const f = preflightFixture(t);
  f.configure({
    hints: [{ script: "checks/refresh.mjs", files: ["schema/**/*.json"], message: "Run node checks/refresh.mjs" }],
  });
  const deleted = delivery(f.root, [], ["schema/deleted.json"]);

  assert.deepEqual(await runSubmitPreflight(f.root, deleted, codedError), []);
  f.write("checks/refresh.mjs", "throw new Error('hints do not execute the generator');\n");
  assert.deepEqual(await runSubmitPreflight(f.root, deleted, codedError), ["Run node checks/refresh.mjs"]);
  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["README.md"]), codedError), []);
});

test("an invalid manifest has a coded diagnostic", async (t) => {
  const f = preflightFixture(t);
  f.configure({ format: { ...format, script: "../checker.mjs" } });

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /Cannot use tools\/task-submit-preflight\.json/u,
  });
});

test("an invalid checks list entry has a coded diagnostic", async (t) => {
  const f = preflightFixture(t);
  f.configure({ checks: [{ script: "checks/ok.mjs", files: [] }] });

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /Cannot use tools\/task-submit-preflight\.json/u,
  });
});

test("multiple declared checks run in sequence and reject on the failing checker", async (t) => {
  const f = preflightFixture(t);
  f.configure({
    checks: [
      { script: "checks/first.mjs", files: ["src/**/*.{ts,js}"] },
      { script: "checks/second.mjs", files: ["src/**/*.ts"] },
    ],
  });
  f.write("checks/first.mjs", 'console.warn("first check advisory warning");\n');
  f.write(
    "checks/second.mjs",
    'console.error("src/main.ts:2:10 - error TS1308: await outside async"); process.exitCode = 1;\n',
  );

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /checks\/second\.mjs.*src\/main\.ts:2:10 - error TS1308/u,
  });

  // A .js file matches only checks/first.mjs and preserves its warning without running checks/second.mjs.
  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/only-js.js"]), codedError), [
    "first check advisory warning",
  ]);
});

test("repository preflight manifest rejects committed TS1308 syntax errors and accepts valid async TypeScript", async (t) => {
  const deliveryRepo = preflightFixture(t),
    git = (...args: readonly string[]) =>
      spawnSync("git", args, {
        cwd: deliveryRepo.root,
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
  copyFileSync(path.join(repositoryRoot, "prettier.config.mjs"), path.join(deliveryRepo.root, "prettier.config.mjs"));
  deliveryRepo.write("package.json", '{"type":"module"}\n');
  assert.equal(git("init", "-q").status, 0);
  git("branch", "-M", "main");
  deliveryRepo.write("src/handler.ts", "export const ok = true;\n");
  assert.equal(git("add", "prettier.config.mjs", "package.json", "src/handler.ts").status, 0);
  assert.equal(git("commit", "-qm", "chore: baseline").status, 0);

  assert.equal(git("checkout", "-qb", "worktree-cut").status, 0);
  // Formatted per Prettier, so check-format passes, while check-ts-syntax catches TS1308!
  deliveryRepo.write(
    "src/handler.ts",
    "export function handleReady(work: Promise<number>) {\n" +
      "  return work.then((value) => {\n" +
      "    const next = await Promise.resolve(value);\n" +
      "    return next;\n" +
      "  });\n" +
      "}\n",
  );
  assert.equal(git("add", "src/handler.ts").status, 0);
  assert.equal(git("commit", "-qm", "feat: missing async on then callback").status, 0);
  const ts1308Commit = git("rev-parse", "HEAD").stdout.trim();

  deliveryRepo.write(
    "src/handler.ts",
    "export function handleReady(work: Promise<number>) {\n" +
      "  return work.then(async (value) => {\n" +
      "    const next = await Promise.resolve(value);\n" +
      "    return next;\n" +
      "  });\n" +
      "}\n",
  );
  assert.equal(git("add", "src/handler.ts").status, 0);
  assert.equal(git("commit", "-qm", "fix: mark callback async").status, 0);
  const validCommit = git("rev-parse", "HEAD").stdout.trim();

  // Keep checkout on baseline main to prove preflight reads committed git blobs without temp files.
  assert.equal(git("checkout", "-q", "main").status, 0);

  await assert.rejects(
    runSubmitPreflight(
      repositoryRoot,
      delivery(deliveryRepo.root, ["src/handler.ts"], ["src/handler.ts"], ts1308Commit),
      codedError,
    ),
    {
      code: "invalid_submission",
      message: /src\/handler\.ts:3:18 - error TS1308:.*\[TS_SYNTAX_CHECK_FAILED\]/su,
    },
  );

  const warnings = await runSubmitPreflight(
    repositoryRoot,
    delivery(deliveryRepo.root, ["src/handler.ts"], ["src/handler.ts"], validCommit),
    codedError,
  );
  assert.deepEqual(warnings, []);

  // Also verify missing-TypeScript degradation through runSubmitPreflight when isolated from workspace node_modules.
  const isolatedRepo = preflightFixture(t);
  isolatedRepo.configure({
    checks: [{ script: "tools/check-ts-syntax.mjs", files: ["**/*.{ts,tsx}"] }],
  });
  mkdirSync(path.join(isolatedRepo.root, "tools"), { recursive: true });
  copyFileSync(
    path.join(repositoryRoot, "tools/check-ts-syntax.mjs"),
    path.join(isolatedRepo.root, "tools/check-ts-syntax.mjs"),
  );
  // Link prettier only (not typescript) to prove missing typescript degrades cleanly to a warning.
  const req = createRequire(import.meta.url);
  const prettierDir = path.dirname(path.dirname(req.resolve("prettier/bin/prettier.cjs")));
  mkdirSync(path.join(isolatedRepo.root, "node_modules"), { recursive: true });
  symlinkSync(prettierDir, path.join(isolatedRepo.root, "node_modules", "prettier"), "junction");

  assert.deepEqual(
    await runSubmitPreflight(
      isolatedRepo.root,
      delivery(deliveryRepo.root, ["src/handler.ts"], ["src/handler.ts"], ts1308Commit),
      codedError,
    ),
    ["Preflight skipped: Local TypeScript is unavailable."],
  );
});
