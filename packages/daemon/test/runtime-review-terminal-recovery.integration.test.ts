// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  readDispatchStream,
  reopenDispatchStream,
} from "../src/daemon-host/dispatch-stream.ts";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForArrival } from "../../../tools/fixtures/event-arrival.ts";

const reviewRecoveryTimeoutMs = process.platform === "win32" ? 120_000 : 20_000;

for (const recovery of ["exit", "recorded-exit", "terminal"] as const) {
  test(
    `a missing Review settles failed through the canonical writer (${recovery})`,
    { timeout: reviewRecoveryTimeoutMs },
    async (t) => {
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        closeoutProfile: "standard",
        runtimePid: 2_147_483_647,
        identitySession: async () => owner.identityAuthorization.session,
      });
      t.after(() => f.close());
      {
        await f.install();
        await f.submit();
        f.disableInstances();
        const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
        assert.ok(dispatch?.type === "runtime_dispatch_requested");
        const { dispatchId, runtimeSessionId } = dispatch.payload;
        if (recovery === "exit") {
          assert.equal(await f.settleReview(dispatchId, runtimeSessionId, "No review was registered."), "failed");
        } else {
          const stream = readDispatchStream(f.root, dispatchId)!;
          const body = "Review was not registered before reviewer settlement.";
          appendRuntimeWorkerRecord(f.root, dispatchId, { kind: "process_exit", exitCode: 0, signal: null });
          if (recovery === "terminal")
            reopenDispatchStream(f.root, stream.header).appendTerminalOutcome(
              {
                payload: {
                  runtimeSessionId,
                  dispatchId,
                  outcome: "failed",
                  exitCode: 0,
                  reasonCode: "review_result_missing",
                  resultRef: `artifact:runtime-result/sha256/${createHash("sha256").update(body).digest("hex")}`,
                  result: {
                    sha256: createHash("sha256").update(body).digest("hex"),
                    size: Buffer.byteLength(body),
                    mediaType: "text/plain; charset=utf-8",
                  },
                  endedAt: "2026-11-01T00:00:00.000Z",
                },
                body,
                reason: body,
              },
              "2026-11-01T00:00:00.000Z",
            );
          await f.reopen();
          assert.equal(await f.awaitOutcome(runtimeSessionId), "failed");
        }
        const terminal = f
          .events()
          .find(
            (event) =>
              event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
          );
        assert.ok(terminal?.type === "runtime_session_outcome_observed");
        assert.equal(terminal.payload.reasonCode, "review_result_missing");
        if (recovery === "terminal") assert.equal(terminal.payload.endedAt, "2026-11-01T00:00:00.000Z");
        const rows = await f.cell().read("repo.task.dispatches", { taskId });
        assert.equal(rows.dispatches.find((row) => row.dispatchId === dispatchId)?.status, "failed");
        const session = await f.cell().read("repo.agentRuntime.sessions.read", { runtimeSessionId: dispatchId });
        assert.equal(session.session.activity.outcome, "failed");
        assert.equal(session.session.liveness, "exited");
        assert.equal(f.events().filter((event) => event.type === "review_recorded").length, 0);
        await f.reopen();
        assert.equal(
          f
            .events()
            .filter(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === runtimeSessionId,
            ).length,
          1,
        );
      }
    },
  );
}

test(
  "startup archives an already settled dispatch without reopening its done task",
  { timeout: reviewRecoveryTimeoutMs },
  async (t) => {
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      runtimePid: 2_147_483_647,
      identitySession: async () => owner.identityAuthorization.session,
    });
    t.after(() => f.close());
    {
      await f.install();
      await f.submit();
      f.disableInstances();
      const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
      assert.ok(dispatch?.type === "runtime_dispatch_requested");
      const { dispatchId, runtimeSessionId } = dispatch.payload,
        reviewId = `review-${dispatchId}`;
      assert.equal((await f.review(runtimeSessionId, reviewId)).outcome, "applied");
      assert.equal(await f.settleReview(dispatchId, runtimeSessionId, "Review recorded."), "succeeded");
      assert.equal((await f.consent(reviewId)).outcome, "applied");
      assert.equal((await f.complete()).outcome, "applied");
      const live = path.join(resolveHarnessLayout(f.root).localRoot, "runtime", "dispatches", `${dispatchId}.jsonl`);
      // Recreate the crash window after the accepted terminal but before the local rename.
      copyFileSync(dispatchStreamPath(f.root, dispatchId), live);
      const before = f.events().length;
      const archived = waitForArrival(
        () => (!existsSync(live) ? true : null),
        (arrive) => {
          const watcher = watch(path.dirname(live), { signal: t.signal }, arrive);
          return () => watcher.close();
        },
      );
      await f.reopen();
      await archived;
      const shown = await f.run({ kind: "task-show", taskId });
      assert.equal(JSON.parse(String(shown.evidence)).task.status, "done");
      assert.equal(f.events().length, before, "archive repair does not write task or runtime transitions");
      await f.reopen();
      assert.equal(existsSync(live), false);
      assert.equal(f.events().length, before);
    }
  },
);

for (const ownerUpdate of [false, true]) {
  test(
    `runtime archive preserves ${ownerUpdate ? "owner-amended" : "original"} same-name task artifacts`,
    { timeout: process.platform === "win32" ? 90_000 : 30_000 },
    async () => {
      const f = await fixture(false, true, true, false, false, { autoSubmit: false });
      try {
        const names = ["bundle.json", "report.md", "delivery-diff.md"],
          oldBody = (name: string) => (name.endsWith(".json") ? '{"version":"worker"}\n' : "# Worker evidence\n"),
          newBody = (name: string) => (name.endsWith(".json") ? '{"version":"owner"}\n' : "# Owner evidence\n"),
          logical = (name: string) => `${f.packagePath}/artifacts/${name}`,
          authored = (root: string, name: string) => path.join(root, "harness", logical(name)),
          git = (...args: string[]) => execFileSync("git", ["-C", f.root, ...args], { encoding: "utf8" }).trim(),
          checkout = git("worktree", "list", "--porcelain")
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("worktree "))
            .map((line) => line.slice(9).trim())
            .find((root) => realpathSync.native(root) !== realpathSync.native(f.root))!;
        assert.ok(checkout);
        for (const name of names) {
          mkdirSync(path.dirname(authored(f.root, name)), { recursive: true });
          writeFileSync(authored(f.root, name), oldBody(name));
          mkdirSync(path.dirname(authored(checkout, name)), { recursive: true });
          writeFileSync(authored(checkout, name), oldBody(name));
        }
        const firstSync = await f.run({ kind: "doc-submit", taskId });
        assert.equal(firstSync.outcome, "applied", JSON.stringify(firstSync));
        await f.submit();
        if (ownerUpdate) {
          for (const name of names) writeFileSync(authored(f.root, name), newBody(name));
          const ownerSync = await f.runPrincipal({ kind: "doc-submit", taskId });
          assert.equal(ownerSync.outcome, "applied", JSON.stringify(ownerSync));
          for (const name of names) {
            const shown = await f.run({ kind: "doc-show", path: logical(name), raw: true });
            assert.equal(shown.evidence, newBody(name));
          }
        }
        await f.install();
        if (ownerUpdate) {
          const amended = await f.runPrincipal({
            kind: "task-submit",
            taskId,
            executionId,
            amend: true,
            asOwner: true,
          });
          assert.equal(amended.outcome, "applied", JSON.stringify(amended));
        }
        const dispatch = f
          .events()
          .filter((event) => event.type === "runtime_dispatch_requested")
          .at(-1);
        assert.ok(dispatch?.type === "runtime_dispatch_requested");
        const { dispatchId, runtimeSessionId } = dispatch.payload;
        await f.settleReview(dispatchId, runtimeSessionId, "Reviewer finished reading artifacts.");
        const archive = f
          .events()
          .find(
            (event) =>
              event.type === "documents_written" &&
              event.payload.changes.some(
                (change) => change.path === `${f.packagePath}/artifacts/dispatches/${dispatchId}.json`,
              ),
          );
        assert.ok(archive?.type === "documents_written", "real runtime settlement must publish an archive");
        const visible = await f.run({
          kind: "receipt-show",
          opId: archive.opId,
          waitFor: ["git_verified", "worktree_visible"],
          timeoutMs: 5000,
        });
        assert.equal(visible.outcome, "applied", JSON.stringify(visible));
        for (const name of names) {
          const expected = ownerUpdate ? newBody(name) : oldBody(name),
            shown = await f.run({ kind: "doc-show", path: logical(name), raw: true });
          assert.equal(shown.evidence, expected, `canonical ${name}`);
          assert.equal(readFileSync(authored(f.root, name), "utf8"), expected, `disk ${name}`);
          assert.equal(readFileSync(authored(checkout, name), "utf8"), oldBody(name), `stale worker ${name}`);
          assert.equal(
            archive.payload.changes.some((change) => change.path === logical(name)),
            false,
          );
        }
      } finally {
        await f.close();
      }
    },
  );
}

// This test owns its fake identity realm: rework dispatch keys are deterministic
// for the fixture task and must not reuse another test's execution principal.
test("fresh and agent-override rework dispatches resolve project interception rules at the common launch port", async () => {
  const global = { id: "global", pattern: "npm publish" },
    firstRule = { id: "first", agent: "first-worker", pattern: "scripts/first" },
    nextRule = { id: "next", agent: "next-worker", pattern: "scripts/next" },
    reviewerRule = { id: "reviewer", agent: "closeout-reviewer", pattern: "git push" },
    f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      commandInterceptions: [global, firstRule, nextRule, reviewerRule],
      // The controlled provider has no OS process. Match the existing stopped-PID
      // fixtures rather than claiming the test runner is a detached worker group.
      runtimePid: 2_147_483_646,
    });
  try {
    for (const id of ["first-worker", "next-worker"])
      assert.equal(
        (
          await f.run({
            kind: "agent-install",
            declaration: {
              schema: "agent-declaration/v1",
              id,
              name: id,
              instructions: "Implement.",
              runtimes: [{ type: "codex", model: "review-model" }],
              role: "worker",
            },
          })
        ).outcome,
        "applied",
      );
    const spawned = await f
      .cell()
      .spawnRuntime(
        { agentId: "first-worker", role: "worker", taskId, prompt: "Implement.", dispatchKey: "interception-first" },
        owner,
      );
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    assert.deepEqual(f.launches.at(-1)?.commandInterceptions, [global, firstRule]);
    const source = f
      .events()
      .find(
        (event) => event.type === "runtime_dispatch_requested" && event.payload.dispatchKey === "interception-first",
      );
    assert.ok(source?.type === "runtime_dispatch_requested");
    const workerBinding = withPolicyGroup(
      {
        actor: {
          principal: owner.actor.principal,
          executor: { kind: "agent" as const, id: `runtime-session:${source.payload.runtimeSessionId}` },
        },
        source: "local" as const,
      },
      "contributor",
    );
    assert.equal((await f.submit(executionId, workerBinding)).outcome, "applied");
    const returned = await f.run({
      kind: "task-rework",
      taskId,
      reason: "Use the next agent.",
      agentId: "next-worker",
    });
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
    assert.equal((returned.continuation as Record<string, unknown>)?.outcome, "applied", JSON.stringify(returned));
    assert.deepEqual(f.launches.at(-1)?.commandInterceptions, [global, nextRule]);
  } finally {
    await f.close();
  }
});
