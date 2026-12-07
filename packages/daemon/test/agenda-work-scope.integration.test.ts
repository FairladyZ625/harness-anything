// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  canonicalRoot,
  workspaceId,
  type DaemonAgendaResult,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  acceptedWorkDecision,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "person-agenda-work" }, executor: { kind: "agent", id: "codex-sol" } } as const;
const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");

/** Two works whose active lanes interleave by task id, with the other work's lanes opening
 * the sort order — the page shape where a post-pagination work filter loses every row. */
const RELEASE_WORK = "task_work_release";
const OTHER_WORK = "task_b_other_work";
const OTHER_LANES = ["task_a_other_lane", "task_c_other_lane"] as const;
const RELEASE_LANES = ["task_work_release_a", "task_work_release_b", "task_work_release_c"] as const;

async function withInterleavedWorks(
  name: string,
  run: (read: (payload?: Record<string, unknown>) => Promise<DaemonAgendaResult>) => Promise<void>,
  sharedWriteSurface = false,
): Promise<void> {
  const rootDir = mkdtempSync(path.join(tmpdir(), `${name}-`)),
    lanePackages = new Map<string, string>();
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId(name),
      rootDir: canonicalRoot(rootDir),
      ownerId: name,
      now: () => "2026-10-08T12:00:00.000Z",
    });
    const decisionRef = await acceptedWorkDecision(cell, binding, name);
    for (const action of [
      { kind: "task-create", taskId: OTHER_WORK, title: "Other work", taskClass: "work", decisionRef },
      { kind: "task-create", taskId: RELEASE_WORK, title: "Release work", taskClass: "work", decisionRef },
      ...OTHER_LANES.map((taskId) => ({
        kind: "task-create",
        taskId,
        title: `Other lane ${taskId}`,
        parentTaskId: OTHER_WORK,
      })),
      ...RELEASE_LANES.map((taskId) => ({
        kind: "task-create",
        taskId,
        title: `Release lane ${taskId}`,
        parentTaskId: RELEASE_WORK,
      })),
    ] as const) {
      const created = await cell.run(action, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(action));
      await waitForFixturePublication(cell, created.opId, binding);
      if ("packagePath" in created) lanePackages.set(action.taskId, String(created.packagePath));
    }
    for (const lane of [...RELEASE_LANES, ...OTHER_LANES]) {
      await realizeTaskPlanFixture(rootDir, lanePackages.get(lane)!, (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      if (sharedWriteSurface && RELEASE_LANES.includes(lane as (typeof RELEASE_LANES)[number])) {
        const packagePath = lanePackages.get(lane)!;
        const authoredPath = path.join(rootDir, "harness", packagePath.replace(/^harness\//u, ""), "task_plan.md");
        const plan = readFileSync(authoredPath, "utf8");
        writeFileSync(
          authoredPath,
          plan.replace(
            "Keep every write inside the fixture repository and its task package.",
            "packages/shared-work-surface.ts",
          ),
        );
        const submitted = await cell.run(
          { kind: "doc-submit", paths: [packagePath.replace(/^harness\//u, "") + "/task_plan.md"] },
          binding,
        );
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      }
      const started = await cell.run({ kind: "task-start", taskId: lane, executionId: `exe_${lane}` }, binding);
      assert.equal(started.outcome, "applied", `task-start ${lane}`);
    }
    await run((payload) => cell.read("repo.agenda.read", payload));
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
}

test("work-scoped overlap alerts cover peers across limit-one cursor pages", async () => {
  await withInterleavedWorks(
    "agenda-work-overlap-cursor",
    async (read) => {
      const pages: DaemonAgendaResult[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await read({ work: RELEASE_WORK, limit: 1, cursor });
        pages.push(page);
        if (page.page.nextCursor === null) break;
        cursor = page.page.nextCursor!;
      }

      const terminalPage = pages.at(-1)!;
      assert.deepEqual(
        terminalPage.surfaceOverlaps?.map(({ taskId, targetTaskId }) => [taskId, targetTaskId].join("\0")).sort(),
        RELEASE_LANES.flatMap((taskId) =>
          RELEASE_LANES.filter((peerId) => peerId !== taskId).map((peerId) => [taskId, peerId].join("\0")),
        ).sort(),
      );
      assert.equal(terminalPage.surfaceOverlapsTruncated, undefined);
    },
    true,
  );
});

test("a work-scoped agenda serves that work's in-flight rows at a small limit", async () => {
  await withInterleavedWorks("agenda-work-small-limit", async (read) => {
    const scoped = await read({ work: RELEASE_WORK, limit: 2 });
    // Pre-fix this page held the other work's two lanes and filtered to zero; the release
    // lanes only appeared once the limit covered the whole repository first page.
    // Since a started member promotes its work root to presented-active, the root itself
    // holds a page slot ahead of its lanes; a root carries no lease or execution of its
    // own, so at limit 2 only one lane renders in-flight.
    assert.deepEqual(
      scoped.inFlight.map(({ taskId }) => taskId),
      ["task_work_release_a"],
    );
    assert.ok(scoped.page.nextCursor, "release lanes still await the next pages");
    assert.ok(
      scoped.inFlight.every(({ work }) => work?.taskId === RELEASE_WORK),
      "every served row names the release work",
    );
  });
});

test("work-scoped cursor pagination walks every release lane exactly once and then ends", async () => {
  await withInterleavedWorks("agenda-work-cursor-walk", async (read) => {
    const collected: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await read({ work: RELEASE_WORK, limit: 1, cursor });
      collected.push(...page.inFlight.map(({ taskId }) => taskId));
      if (page.page.nextCursor === null) break;
      cursor = page.page.nextCursor;
    }
    assert.deepEqual(collected, [...RELEASE_LANES]);
    assert.equal(new Set(collected).size, collected.length, "no lane repeats across pages");
  });
});

test("an unscoped agenda keeps serving the repository-wide page order", async () => {
  await withInterleavedWorks("agenda-work-unscoped-control", async (read) => {
    const unscoped = await read({ limit: 2 });
    // The other work's root now interleaves as a presented-active row between its lanes;
    // it holds no lease, so only the lane renders in-flight. Row order itself is
    // unchanged (pinned, then task id) — the cursor-walk test above pins the mechanics.
    assert.deepEqual(
      unscoped.inFlight.map(({ taskId }) => taskId),
      ["task_a_other_lane"],
    );
  });
});

function initRepo(rootDir: string): void {
  const git = (...args: readonly string[]) => execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf-8" });
  git("init", "-q");
  git("config", "user.name", "Agenda Work Scope Test");
  git("config", "user.email", "agenda-work@example.invalid");
  git("commit", "--allow-empty", "-qm", "base");
}
