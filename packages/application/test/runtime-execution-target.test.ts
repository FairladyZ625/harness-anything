// harness-test-tier: fast
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { waitForSandboxReply } from "../src/commands/runtime-execution-target.ts";

test("sandbox reply releases the listener on failure and observes late transport rejection after abort", async () => {
  const controller = new AbortController();
  const failure = new Error("transport failed");
  await assert.rejects(waitForSandboxReply(Promise.reject(failure), controller.signal), (error) => error === failure);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const transport = Promise.withResolvers<string>();
  const reply = waitForSandboxReply(transport.promise, controller.signal);
  controller.abort();
  await assert.rejects(reply, (error) => error === controller.signal.reason);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  transport.reject(failure);
});
