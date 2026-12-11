// harness-test-tier: contract
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { dispatchStreamPath } from "../src/daemon-host/dispatch-stream.ts";
import { openDaemonRequestLog } from "../src/daemon-host/request-log.ts";
import { adoptNativeProcess } from "../src/daemon-host/runtime-spawn-process.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { assessSnapshotAdmission, trimmedReplicaPlan } from "../src/daemon-host/fleet/basebackup-guard.ts";
import { FLEET_FRAME_BYTES, type FleetFrameV1 } from "../src/daemon-host/fleet/command-protocol.ts";
import { FleetTransferAssembler, FleetTransferError } from "../src/daemon-host/fleet/command-transfer.ts";
import {
  acquireRuntimeProcessPermit,
  resetRuntimeProcessAdmission,
  RuntimeAdmissionRefused,
  configureRuntimeProcessAdmission,
} from "../src/daemon-host/process-admission.ts";
import { planWorktreeRecycle, removeWorktreesInOrder } from "../src/daemon-host/worktree-node-modules-cleanup.ts";
test("snapshot admission refuses a disk that cannot hold twice the archive", () => {
  assert.equal(assessSnapshotAdmission({ snapshotBytes: 100, availableBytes: 199 }).admit, false);
  assert.equal(assessSnapshotAdmission({ snapshotBytes: 100, availableBytes: 200 }).admit, true);
  assert.equal(assessSnapshotAdmission({ snapshotBytes: 100, availableBytes: null }).admit, true);
  assert.equal(trimmedReplicaPlan("none").blobs, "trim");
  assert.equal(trimmedReplicaPlan("in_flight").blobs, "lazy-cold");
  assert.equal(trimmedReplicaPlan("include_done").blobs, "complete");
});

test("worktree recycle removes node_modules before the checkout", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-worktree-recycle-"));
  t.after(() => removeTempRepository(root));
  const worktree = path.join(root, "checkout");
  mkdirSync(path.join(worktree, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(worktree, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  assert.deepEqual(planWorktreeRecycle(["a", "b"], 2), []);
  assert.deepEqual(planWorktreeRecycle(["a", "b", "c"], 2), ["c"]);
  const order: string[] = [];
  removeWorktreesInOrder([worktree], (dir) => {
    order.push(existsSync(path.join(dir, "node_modules")) ? "modules-present" : "modules-gone");
    order.push("checkout");
  });
  assert.deepEqual(order, ["modules-gone", "checkout"]);
});

test("a rejected transfer does not lock the next begin", (t) => {
  let calls = 0;
  const assembler = new FleetTransferAssembler({
    maxConcurrent: 1,
    timeoutMs: 30_000,
    reserve: () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("full"), { code: "budget", message: "full" });
      return { release() {} };
    },
  });
  t.after(() => assembler.reset());
  const begin = (messageId: string): FleetFrameV1 =>
    ({
      schema: "fleet.transfer.begin/v1",
      messageId,
      correlationId: `c-${messageId}`,
      direction: "request",
      repoId: "repo-xfer",
      totalBytes: FLEET_FRAME_BYTES + 1,
      sha256: "ab".repeat(32),
    }) as FleetFrameV1;
  assert.throws(() => assembler.push(begin("t1")), FleetTransferError);
  assert.equal(assembler.push(begin("t2")), null);
  assert.equal(
    assembler.push({
      schema: "fleet.transfer.chunk/v1",
      messageId: "chunk-1",
      transferId: "t1",
      sequence: 0,
      offset: 0,
      dataBase64: Buffer.from("late").toString("base64"),
    } as FleetFrameV1),
    null,
  );
});

test("a stalled request log drops lines and does not grow the pending chain", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-request-log-drop-"));
  t.after(() => removeTempRepository(root));
  const repoRoot = path.join(root, "repo");
  mkdirSync(path.join(repoRoot, "harness"), { recursive: true });
  writeFileSync(
    path.join(repoRoot, "harness", "harness.yaml"),
    "schema: harness-anything/v1\nname: repo-drop\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  const log = openDaemonRequestLog({
    resolveRootDir: () => repoRoot,
    maxPending: 2,
    openFile: () => new Promise(() => undefined),
  });
  const entry = {
    method: "test",
    repoId: "repo-drop",
    command: "not-a-command",
    connectionId: "c1",
    auth: { transportKind: "unix-socket" } as DaemonAuthenticationContext,
    executor: null,
    ok: true,
    outcome: null,
    code: null,
    opId: null,
    durationMs: 1,
  };
  log.record(entry);
  log.record(entry);
  log.record(entry);
  assert.equal(log.dropped(), 1);
});

test("process admission refuses a full concurrency budget and a full disk", async (t) => {
  t.after(() => resetRuntimeProcessAdmission());
  configureRuntimeProcessAdmission({ maxConcurrent: 1, minFreeBytes: 0 });
  const permit = await acquireRuntimeProcessPermit(tmpdir());
  try {
    await assert.rejects(acquireRuntimeProcessPermit(tmpdir()), (error: unknown) => {
      assert.ok(error instanceof RuntimeAdmissionRefused);
      assert.equal(error.kind, "concurrency");
      return true;
    });
  } finally {
    permit.release();
  }
  configureRuntimeProcessAdmission({ maxConcurrent: 8, minFreeBytes: Number.MAX_SAFE_INTEGER });
  await assert.rejects(acquireRuntimeProcessPermit(tmpdir()), (error: unknown) => {
    assert.ok(error instanceof RuntimeAdmissionRefused);
    assert.equal(error.kind, "disk");
    return true;
  });
});

test("evidence-pipe backpressure park preserves JSONL newlines and flushes parked lines plus EOF on attach", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-evidence-park-"));
  t.after(() => removeTempRepository(root));
  const dispatchId = "dispatch_0123456789abcdef01234567";
  const stream = dispatchStreamPath(root, dispatchId);
  mkdirSync(path.dirname(stream), { recursive: true });
  const initialLines: string[] = [];
  for (let i = 0; i < 8194; i += 1) {
    initialLines.push(JSON.stringify({ kind: "provider_event", event: { seq: i } }));
  }
  writeFileSync(stream, `${initialLines.join("\n")}\n`);

  const proc = adoptNativeProcess(root, dispatchId, process.pid);
  t.after(() => proc.release());

  // Let initial drain fill the 8192-entry evidence pipe and park lines 8192 and 8193.
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Append one more event + process_exit while evidence is still full so the new chunk
  // concatenates onto the parked buffer and hits EOF before onOutput attaches.
  appendFileSync(
    stream,
    `${JSON.stringify({ kind: "provider_event", event: { seq: 8194 } })}\n${JSON.stringify({ kind: "process_exit", exitCode: 0 })}\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));

  const received: number[] = [];
  let resolveExit: (value: { code: number | null; reason: string | undefined }) => void = () => undefined;
  const exited = new Promise<{ code: number | null; reason: string | undefined }>((resolve) => {
    resolveExit = resolve;
  });
  proc.onExit((code, reason) => resolveExit({ code, reason }));
  proc.onOutput((chunk) => {
    const parsed = JSON.parse(chunk.trim()) as { readonly seq: number };
    received.push(parsed.seq);
  });

  const outcome = await Promise.race([
    exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for parked EOF")), 5_000)),
  ]);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.reason, undefined);
  assert.equal(received.length, 8195);
  assert.equal(received[0], 0);
  assert.equal(received[8191], 8191);
  assert.equal(received[8192], 8192);
  assert.equal(received[8193], 8193);
  assert.equal(received[8194], 8194);
});
