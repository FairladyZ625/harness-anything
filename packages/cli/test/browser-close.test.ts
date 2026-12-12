// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { waitForBrowserClose } from "../src/cli/gui-launch.ts";

test("GUI and FDE browser shutdown forward close failure and remove both signal listeners", async () => {
  const before = process.listeners("SIGTERM");
  const interrupts = process.listeners("SIGINT");
  const failure = new Error("broker close failed");
  const closed = waitForBrowserClose({ url: "http://localhost", close: async () => Promise.reject(failure) });
  const added = process.listeners("SIGTERM").filter((listener) => !before.includes(listener));
  assert.equal(added.length, 1);
  added[0]("SIGTERM");
  await assert.rejects(closed, (error) => error === failure);
  assert.deepEqual(process.listeners("SIGTERM"), before);
  assert.deepEqual(process.listeners("SIGINT"), interrupts);
});
