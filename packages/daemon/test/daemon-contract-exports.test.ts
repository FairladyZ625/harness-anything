// harness-test-tier: fast
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { decisionProviderAdapterRegistry } from "../src/daemon-host/decision-providers/index.ts";
import { registerChannelOutboundAdapter } from "../src/daemon-host/channel-outbox.ts";
import { createTrackedRepoMaps } from "../src/daemon-host/daemon-host-lifecycle-api.ts";
import { DOC_COMMAND_FRAME_MAX_BYTES } from "../src/daemon-host/doc-sync-actions.ts";
import { readFleetReceiptClient } from "../src/daemon-host/fleet/peer.ts";
import { makeOpaqueTaskAncestorReader } from "../src/daemon-host/host-action-authorization.ts";
import { serializeSquadEntityCatalog } from "../src/daemon-host/protocol/agent-entity-contract.ts";
import { launchExitNotification } from "../src/daemon-host/runtime-spawn.ts";
import {
  TASK_ROOT_THRESHOLD_ENV,
  TASK_ROOT_THRESHOLD_SETTING,
  TASK_WIP_LIMIT_ENV,
} from "../src/daemon-host/task-wip-settings.ts";

test("daemon contract constants and opaque ancestor reader behave consistently", () => {
  assert.ok(Number.isSafeInteger(DOC_COMMAND_FRAME_MAX_BYTES) && DOC_COMMAND_FRAME_MAX_BYTES > 1024);
  assert.equal(makeOpaqueTaskAncestorReader({}), undefined);
  const reader = makeOpaqueTaskAncestorReader({
    readTaskAuthorizationMetadata: (taskId: string) => ({ taskId, parentTaskId: "work-1", scope: null }),
  });
  assert.equal(typeof reader, "function");
  assert.equal(typeof TASK_ROOT_THRESHOLD_ENV, "string");
  assert.equal(typeof TASK_ROOT_THRESHOLD_SETTING, "string");
  assert.equal(typeof TASK_WIP_LIMIT_ENV, "string");
  assert.equal(typeof decisionProviderAdapterRegistry, "object");
  assert.equal(typeof serializeSquadEntityCatalog, "function");
  assert.equal(typeof launchExitNotification, "function");
  assert.equal(typeof registerChannelOutboundAdapter, "function");
  assert.equal(typeof createTrackedRepoMaps, "function");
  assert.equal(typeof readFleetReceiptClient, "function");
  assert.equal(existsSync(new URL("../src/writer-cell/repo-writer-worker.ts", import.meta.url)), true);
});
