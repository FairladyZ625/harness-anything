// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createMailboxWakePump } from "../src/daemon-host/mailbox-wake-pump.ts";

test("tracking a failed mailbox task preserves its rejection and drains without a second rejection", async (t) => {
  const unhandled: unknown[] = [];
  const observe = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", observe);
  t.after(() => process.off("unhandledRejection", observe));

  const pump = createMailboxWakePump({
    closeSignal: new AbortController().signal,
    now: () => new Date().toISOString(),
  });
  const failure = Object.assign(new Error("mailbox failure"), { code: "unavailable", status: 503 });
  const task = Promise.reject(failure);
  pump.trackTask(task);
  await assert.rejects(task, (error) => error === failure);
  await pump.closeAll();
  await setImmediate();
  t.diagnostic(`mailbox caller received original error, unhandledRejection=${unhandled.length}`);
  assert.deepEqual(unhandled, []);
});
