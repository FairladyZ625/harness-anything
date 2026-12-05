// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { createFleetEdgeConnectionBackoff } from "../src/daemon-host/fleet-edge-runtime-backoff.ts";

test("offline Center calls share one attempt per cooldown and reset after recovery", async () => {
  let now = 0;
  let attempts = 0;
  const delays: number[] = [];
  const backoff = createFleetEdgeConnectionBackoff(
    (_error, delay) => delays.push(delay),
    () => now,
  );
  let previousFailure: Error | undefined;
  for (const [code, delay] of [
    ["ECONNRESET", 2_000],
    ["ETIMEDOUT", 4_000],
    ["ECONNREFUSED", 8_000],
    ["ECONNRESET", 16_000],
    ["ECONNRESET", 32_000],
    ["ECONNRESET", 60_000],
    ["ECONNRESET", 60_000],
  ] as const) {
    const before = attempts;
    const failure = Object.assign(new Error(code), { code });
    const connect = async () => {
      attempts++;
      throw failure;
    };
    const attempt = backoff.run(connect);
    const other = backoff.run(connect);
    await assert.rejects(attempt, (error) => error === failure);
    await assert.rejects(other, (error) => error === (previousFailure ?? failure));
    now += delay - 1;
    await assert.rejects(backoff.run(connect), (error) => error === failure);
    assert.equal(backoff.retryDelayMs(), 1);
    assert.equal(attempts - before, 1, "concurrent requests share one connection attempt");
    previousFailure = failure;
    now++;
  }
  assert.deepEqual(delays, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  assert.equal(await backoff.run(async () => "connected"), "connected");
  assert.equal(backoff.retryDelayMs(), undefined);
  await assert.rejects(
    backoff.run(async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    }),
    { code: "ECONNREFUSED" },
  );
  assert.equal(delays.at(-1), 2_000);
});
