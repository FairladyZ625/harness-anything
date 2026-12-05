// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { closeSqliteEventStoresUnder } from "@harness-anything/storage";
import { readAgentDeclarationResolution } from "../src/daemon-host/agent-declaration-resolution.ts";
import { install } from "./agent-entities.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("repeated schedule agent resolution keeps SQLite ledger handles bounded", async (t) => {
  if (!existsSync("/proc/self/fd")) {
    t.skip("requires Linux /proc/self/fd for SQLite file-descriptor counting");
    return;
  }
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-resolution-lifecycle-"));
  try {
    await install({
      rootDir,
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "scheduled-reviewer",
        name: "Scheduled reviewer",
        instructions: "Review precisely.",
        runtimes: [{ type: "codex" }],
      },
    });
    closeSqliteEventStoresUnder(rootDir);
    const before = readdirSync("/proc/self/fd").length;
    for (let index = 0; index < 50; index += 1) {
      assert.equal(
        readAgentDeclarationResolution({ rootDir, agentId: "scheduled-reviewer" })?.declaration.id,
        "scheduled-reviewer",
      );
    }
    const openedDescriptors = readdirSync("/proc/self/fd").length - before;
    assert.ok(
      openedDescriptors <= 2,
      `50 schedule eligibility reads opened ${openedDescriptors} SQLite file descriptors`,
    );
  } finally {
    closeSqliteEventStoresUnder(rootDir);
    removeTempRepository(rootDir);
  }
});
