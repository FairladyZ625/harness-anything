// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { createFleetEdgeRuntimeWorkQueue } from "../src/daemon-host/fleet-edge-runtime-read.ts";

interface PendingDelay {
  readonly delayMs: number;
  readonly resolve: () => void;
  readonly isPending: () => boolean;
}

function controlledQueue(onError: (error: unknown) => void, onRecovered?: (failures: number) => void) {
  let now = 0;
  const delays: PendingDelay[] = [];
  const queue = createFleetEdgeRuntimeWorkQueue(
    (error, report) => {
      if (report) onError(error);
    },
    {
      now: () => now,
      sleep: (delayMs, signal) =>
        new Promise<void>((resolve) => {
          let pending = true;
          const finish = () => {
            if (!pending) return;
            pending = false;
            signal.removeEventListener("abort", finish);
            const index = delays.indexOf(delay);
            if (index >= 0) delays.splice(index, 1);
            resolve();
          };
          const delay = { delayMs, resolve: finish, isPending: () => pending };
          delays.push(delay);
          signal.addEventListener("abort", finish, { once: true });
        }),
      ...(onRecovered ? { onRecovered } : {}),
    },
  );
  return {
    queue,
    delays,
    advance: () => {
      let next = delays.shift();
      while (next && !next.isPending()) next = delays.shift();
      assert.ok(next, "expected a scheduled retry delay");
      now += next.delayMs;
      next.resolve();
    },
  };
}

async function waitForDelays(delays: readonly PendingDelay[], expected: number): Promise<void> {
  for (let attempt = 0; attempt < 8 && delays.length < expected; attempt += 1) await Promise.resolve();
  assert.equal(delays.length, expected, "queue should enter its next retry delay");
}

function codedError(code: string): Error & { readonly code: string } {
  return Object.assign(new Error(`Center request failed with ${code}`), { code });
}

test("fleet-edge work queue exponentially backs off network failures and caps the delay", async (context) => {
  const logged: unknown[] = [],
    controlled = controlledQueue((error) => logged.push(error)),
    expectedDelays = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
  context.after(() => controlled.queue.close());

  for (let index = 0; index < expectedDelays.length; index += 1) {
    const attempt = controlled.queue.schedule(() => {
      throw codedError("ECONNRESET");
    });
    if (index > 0) controlled.advance();
    await assert.rejects(attempt, /ECONNRESET/u);
    await waitForDelays(controlled.delays, 1);
    assert.equal(controlled.delays[0]!.delayMs, expectedDelays[index]);
  }
  assert.equal(logged.length, 3, "the first failure and each elapsed 60s cooldown are reported");
});

test("fleet-edge work queue throttles repeated errors and resets backoff after recovery", async (context) => {
  const logged: unknown[] = [],
    recovered: number[] = [],
    controlled = controlledQueue(
      (error) => logged.push(error),
      (failures) => recovered.push(failures),
    );
  context.after(() => controlled.queue.close());

  const firstFailure = controlled.queue.schedule(() => {
    throw codedError("ECONNRESET");
  });
  await assert.rejects(firstFailure, /ECONNRESET/u);
  await waitForDelays(controlled.delays, 1);
  assert.equal(controlled.delays[0]!.delayMs, 2_000);
  assert.equal(logged.length, 1);

  const localWork = controlled.queue.schedule(() => undefined);
  controlled.advance();
  await localWork;
  assert.deepEqual(recovered, [], "local work success does not prove Center recovery");

  await controlled.queue.centerCall(Promise.resolve(undefined));
  await controlled.queue.drain();
  assert.deepEqual(recovered, [1], "an observed Center success cancels the active backoff immediately");

  const expectedDelays = [2_000, 4_000, 8_000, 16_000, 32_000];
  for (let index = 0; index < expectedDelays.length; index += 1) {
    const failure = controlled.queue.schedule(() => {
      throw codedError("ECONNRESET");
    });
    if (index > 0) controlled.advance();
    await assert.rejects(failure, /ECONNRESET/u);
    await waitForDelays(controlled.delays, 1);
    assert.equal(controlled.delays[0]!.delayMs, expectedDelays[index]);
  }
  assert.equal(logged.length, 2, "same-kind failures inside the cooldown do not repeat the log");

  await controlled.queue.centerCall(Promise.resolve(undefined));
  assert.deepEqual(recovered, [1, 5]);

  const afterRecovery = controlled.queue.schedule(() => {
    throw codedError("ECONNRESET");
  });
  await assert.rejects(afterRecovery, /ECONNRESET/u);
  await waitForDelays(controlled.delays, 1);
  assert.equal(controlled.delays[0]!.delayMs, 2_000);
  assert.equal(logged.length, 3, "recovery resets log throttling and the next failure is reported");
});

test("fleet-edge work queue leaves non-network failures immediate", async () => {
  const logged: unknown[] = [],
    controlled = controlledQueue((error) => logged.push(error));
  const failure = controlled.queue.schedule(() => {
    throw new Error("invalid runtime transition");
  });
  await assert.rejects(failure, /invalid runtime transition/u);
  await Promise.resolve();
  assert.equal(controlled.delays.length, 0);
  assert.equal(logged.length, 1);
  controlled.queue.close();
});

test("fleet-edge work queue backs off timeout, refusal, and unreachable network errors", async (context) => {
  for (const code of ["ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH"]) {
    const controlled = controlledQueue(() => undefined);
    context.after(() => controlled.queue.close());
    const failure = controlled.queue.schedule(() => {
      throw codedError(code);
    });
    await assert.rejects(failure, new RegExp(code, "u"));
    await waitForDelays(controlled.delays, 1);
    assert.equal(controlled.delays[0]!.delayMs, 2_000, code);
    controlled.queue.close();
  }
});

test("fleet-edge work queue classifies a wrapped network error by its cause", async (context) => {
  const controlled = controlledQueue(() => undefined);
  context.after(() => controlled.queue.close());
  const failure = controlled.queue.schedule(() => {
    throw new Error("Runtime recovery failed while reaching the Center.", { cause: codedError("ECONNREFUSED") });
  });
  await assert.rejects(
    failure,
    (error: unknown) =>
      error instanceof Error &&
      error.cause instanceof Error &&
      "code" in error.cause &&
      error.cause.code === "ECONNREFUSED",
  );
  await waitForDelays(controlled.delays, 1);
  assert.equal(controlled.delays[0]!.delayMs, 2_000);
});
