// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { BuiltinPolicyAdapter } from "../../src/builtin/builtin-policy-adapter.ts";
import { pruneExpiredSessions, readState, writeState } from "../../src/builtin/state.ts";
import { runtimeExecutionLifetimeMs, type RuntimeExecutionPrincipal } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

test("BuiltinPolicyAdapter caches state across worker RPCs without repeated JSON.parse and prunes expired sessions on write", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-builtin-cache-prune-"));
  t.after(() => removeTempRepository(userRoot));

  const adapter = new BuiltinPolicyAdapter({ userRoot });
  adapter.addUser({
    username: "owner",
    personId: "person-owner",
    email: "owner@example.invalid",
    displayName: "Owner",
    password: "fixture-password",
  });
  const centerToken = adapter.issueCenterToken();

  // Seed expired human sessions + old expired execution sessions past grace + live session.
  const nowMs = Date.now();
  const baseState = readState(userRoot);
  writeState(
    userRoot,
    {
      ...baseState,
      sessions: [
        {
          tokenHash: "expired-human-1",
          personId: "person-owner",
          subject: "sub-1",
          expiresAt: nowMs - 1_000,
          sessionExpiresAt: nowMs - 1_000,
          roles: [],
        },
        {
          tokenHash: "expired-exec-ancient",
          personId: "person-owner",
          subject: "execution:ancient",
          expiresAt: nowMs - runtimeExecutionLifetimeMs - 60_000,
          sessionExpiresAt: null,
          roles: [],
          executionPrincipal: {
            personId: "person-owner",
            repoId: "repo-1",
            runtimeSessionId: "rt-ancient",
            dispatchId: "dispatch-ancient",
            taskId: "task-1",
            executionId: "exe-ancient",
            role: "implementation",
            source: "local",
            expiresAt: new Date(nowMs - runtimeExecutionLifetimeMs - 60_000).toISOString(),
          },
        },
      ],
    },
    nowMs,
  );
  assert.equal(
    readState(userRoot).sessions.length,
    0,
    "writeState must prune expired human & past-grace execution sessions",
  );

  const livePrincipal: RuntimeExecutionPrincipal = {
    personId: "person-owner",
    repoId: "repo-1",
    runtimeSessionId: "rt-live",
    dispatchId: "dispatch-live",
    taskId: "task-1",
    executionId: "exe-live",
    role: "implementation",
    source: "local",
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  };
  const credential = await adapter.issueExecutionCredential(centerToken, livePrincipal);

  // Measure JSON.parse calls during 20 consecutive authenticateExecutionCredential RPCs:
  // stat-validated instance cache must execute 0 JSON.parse calls!
  const originalParse = JSON.parse;
  let parseCount = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCount += 1;
    return originalParse(...args);
  }) as typeof JSON.parse;
  try {
    for (let i = 0; i < 20; i += 1) {
      const authed = await adapter.authenticateExecutionCredential(centerToken, credential);
      assert.equal(authed.dispatchId, "dispatch-live");
    }
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(
    parseCount,
    0,
    "warm stat-validated BuiltinPolicyAdapter cache must perform 0 JSON.parse on worker RPCs",
  );

  // Hard cap check on pruneExpiredSessions.
  const many = Array.from({ length: 600 }, (_, index) => ({
    tokenHash: `live-${index}`,
    personId: "person-owner",
    subject: `sub-${index}`,
    expiresAt: nowMs + 60_000 + index,
    sessionExpiresAt: nowMs + 60_000 + index,
    roles: [],
  }));
  const pruned = pruneExpiredSessions(many, nowMs, { maxSessions: 128 });
  assert.equal(pruned.length, 128);
  assert.equal(pruned[0]?.tokenHash, "live-472");
  assert.equal(pruned.at(-1)?.tokenHash, "live-599");
});
