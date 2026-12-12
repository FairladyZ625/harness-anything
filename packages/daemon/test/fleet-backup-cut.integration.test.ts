// harness-test-tier: integration
import test from "node:test";
import { runCut } from "./fixtures/fleet-backup-cut/driver.ts";
import { runLifecycle } from "./fixtures/fleet-backup-cut/lifecycle.ts";

test("a stationary first replica pins one accepted and projected cut", { timeout: 120_000 }, (t) =>
  runCut(t, "stationary"),
);
test("a first replica preserves one cut across a real center write between SELECTs", { timeout: 120_000 }, (t) =>
  runCut(t, "between-selects"),
);
test("a real center write after pinning preserves first replica catch-up", { timeout: 120_000 }, (t) =>
  runCut(t, "after-pinned"),
);
test("a cancelled backup queue waiter never starts a worker or occupies the write queue", { timeout: 120_000 }, (t) =>
  runLifecycle(t, "queued-abort"),
);
test("a failure before pinning preserves its error and leaves the write queue free", { timeout: 120_000 }, (t) =>
  runLifecycle(t, "before-pinned-failure"),
);
test(
  "an archive failure after pinning preserves its error and leaves the write queue free",
  { timeout: 120_000 },
  (t) => runLifecycle(t, "after-pinned-failure"),
);
test("cancelling a pinned archive stops its worker and leaves the write queue free", { timeout: 120_000 }, (t) =>
  runLifecycle(t, "after-pinned-abort"),
);
