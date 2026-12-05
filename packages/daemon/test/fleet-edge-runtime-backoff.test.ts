// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { createFleetEdgeConnectionBackoff } from "../src/daemon-host/fleet-edge-runtime-backoff.ts";

test("offline calls cool down and reset after recovery", async () => {
  let now = 0;
  let attempts = 0;
  const delays: number[] = [];
  const backoff = createFleetEdgeConnectionBackoff(
    (_error, delay) => delays.push(delay),
    () => now,
  );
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
    await assert.rejects(attempt, (error) => error === failure);
    await assert.rejects(backoff.run(connect), (error) => error === failure);
    now += delay - 1;
    await assert.rejects(backoff.run(connect), (error) => error === failure);
    assert.equal(backoff.retryDelayMs(), 1);
    assert.equal(attempts - before, 1, "cooldown rejects requests without another connection attempt");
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

test("healthy concurrent Center calls keep independent operation results", async () => {
  let attempts = 0;
  const backoff = createFleetEdgeConnectionBackoff(
    () => undefined,
    () => 0,
  );
  const first = backoff.run(async () => {
    attempts++;
    return "first-operation";
  });
  const second = backoff.run(async () => {
    attempts++;
    return "second-operation";
  });

  assert.deepEqual(await Promise.all([first, second]), ["first-operation", "second-operation"]);
  assert.equal(attempts, 2);
});

test("half-open probe gates concurrent calls without sharing its operation result", async () => {
  let now = 0;
  let attempts = 0;
  const failure = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  const backoff = createFleetEdgeConnectionBackoff(
    () => undefined,
    () => now,
  );
  await assert.rejects(
    backoff.run(async () => {
      attempts++;
      throw failure;
    }),
    (error) => error === failure,
  );

  now = 2_000;
  let resolveProbe!: (value: string) => void;
  const probe = backoff.run(
    () =>
      new Promise<string>((resolve) => {
        attempts++;
        resolveProbe = resolve;
      }),
  );
  await assert.rejects(
    backoff.run(async () => {
      attempts++;
      return "unexpected-operation-result";
    }),
    (error) => error === failure,
  );
  assert.equal(attempts, 2);
  resolveProbe("probe-operation-result");
  assert.equal(await probe, "probe-operation-result");
});
