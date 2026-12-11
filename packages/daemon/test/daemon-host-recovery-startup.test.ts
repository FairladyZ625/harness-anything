// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { RegisteredRepoInput } from "../src/daemon-host/daemon-host-context.ts";
import type { DaemonHostRegistryContext } from "../src/daemon-host/daemon-host-context.ts";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { attachInitial } from "../src/daemon-host/daemon-host-recovery.ts";

test("initial attachment starts later repositories without waiting for an earlier slow attach", async () => {
  const repos: RegisteredRepoInput[] = [
      { repoId: "slow", canonicalRoot: "/slow", authoredBranch: "main", mode: "local" },
      { repoId: "fast", canonicalRoot: "/fast", authoredBranch: "main", mode: "local" },
    ],
    started: string[] = [];
  let releaseSlow!: () => void;
  const slowAttachment = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const context = {
    repos,
    closing: false,
    input: {},
    warming: new Map(repos.map((repo) => [repo.repoId, {} as never])),
    cells: new Map(),
    unavailable: new Map(),
    pruneMissingRoot: () => false,
    openRegistered: (repo: RegisteredRepoInput) => {
      started.push(repo.repoId);
      return repo.repoId === "slow" ? slowAttachment : Promise.resolve();
    },
    latchUnavailable: () => assert.fail("unexpected attach failure"),
    unavailableStatus: () => assert.fail("unexpected attach failure"),
  } as unknown as DaemonHostRegistryContext;

  const attachments = attachInitial(context);
  try {
    assert.deepEqual(started, ["slow", "fast"]);
  } finally {
    releaseSlow();
  }
  await attachments;
});

test("initial attachment runs with bounded policy concurrency of 4 repositories in parallel", async () => {
  assert.equal(daemonRuntimePolicy.defaultValue.daemon.initialAttachConcurrency, 4);
  const repos: RegisteredRepoInput[] = Array.from({ length: 6 }, (_, index) => ({
    repoId: `repo-${index}`,
    canonicalRoot: `/repo-${index}`,
    authoredBranch: "main",
    mode: "local",
  }));
  const gates = new Map(repos.map((repo) => [repo.repoId, Promise.withResolvers<void>()]));
  const started: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const context = {
    repos,
    closing: false,
    input: {},
    warming: new Map(repos.map((repo) => [repo.repoId, {} as never])),
    cells: new Map(),
    unavailable: new Map(),
    pruneMissingRoot: () => false,
    openRegistered: async (repo: RegisteredRepoInput) => {
      started.push(repo.repoId);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await gates.get(repo.repoId)!.promise;
        context.cells.set(repo.repoId, {} as never);
      } finally {
        inFlight -= 1;
      }
    },
    latchUnavailable: () => assert.fail("unexpected attach failure"),
    unavailableStatus: () => assert.fail("unexpected attach failure"),
  } as unknown as DaemonHostRegistryContext;

  const attachments = attachInitial(context);
  try {
    assert.deepEqual(started, ["repo-0", "repo-1", "repo-2", "repo-3"]);
    assert.equal(inFlight, 4);
    assert.equal(maxInFlight, 4);

    gates.get("repo-0")!.resolve();
    gates.get("repo-1")!.resolve();
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();

    assert.deepEqual(started, ["repo-0", "repo-1", "repo-2", "repo-3", "repo-4", "repo-5"]);
    assert.equal(maxInFlight, 4);
  } finally {
    for (const gate of gates.values()) gate.resolve();
  }
  await attachments;
  assert.equal(context.cells.size, 6);
});
