// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { activeTaskClaimFence, requireCurrentExecutionScope } from "../src/daemon-host/runtime-execution-scope.ts";
import { executionLifecycle, principal } from "./runtime-execution-credential.fixtures.ts";

test("write commit boundary rejects unexpired fenced capability tokens after claimFence preemption, writerEpoch advance, or policyEpoch revocation", () => {
  const actor = {
    principal: { personId: "person-worker" },
    executor: { kind: "agent" as const, id: "runtime-session:runtime-worker" },
  };
  let leaseExecutionId = "execution-worker";
  const boundFence = activeTaskClaimFence({ phase: "held", executionId: leaseExecutionId, actor })!;
  const fencedPrincipal = {
    ...principal(),
    claimFence: boundFence,
    writerEpoch: 11,
    policyEpoch: 3,
  };
  const projection = {
    readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness: "live",
      outcome: null,
      taskBindings: [{ taskId: fencedPrincipal.taskId, executionId: fencedPrincipal.executionId }],
    }),
    readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId: fencedPrincipal.dispatchId } }),
    currentLease: () => ({ phase: "held", actor, executionId: leaseExecutionId, source: "local" }),
  } as never;
  const baseInput = {
    action: { kind: "task-progress-append", taskId: fencedPrincipal.taskId },
    binding: { executionPrincipal: fencedPrincipal, actor, source: "local" as const, writerEpoch: 11 },
    projection,
    now: new Date().toISOString(),
    currentPolicyEpoch: 3,
  };

  // Matching fences succeed.
  assert.doesNotThrow(() => requireCurrentExecutionScope(baseInput));

  // Lease preempted by another execution/worker -> immediate fence-mismatch rejection.
  leaseExecutionId = "execution-preempted";
  assert.throws(
    () => requireCurrentExecutionScope(baseInput),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    },
  );
  leaseExecutionId = "execution-worker";

  // Writer epoch advanced -> immediate fence-mismatch rejection.
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, binding: { ...baseInput.binding, writerEpoch: 12 } }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    },
  );

  // Revocation/policy epoch advanced -> immediate revoked rejection.
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, currentPolicyEpoch: 4 }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "revoked");
      return true;
    },
  );

  // Terminal dispatch (canWrite=false) with released lease (null) rejects with dispatch scope,
  // preserving terminal scope refusal ahead of active-lease fence mismatch.
  const terminalProjection = {
    ...projection,
    readDispatchLifecycle() {
      return {
        status: "ready" as const,
        rows: [
          {
            attempt: { phase: "closed", outcome: "succeeded" },
            policy: { canWrite: false, canPublish: false, attemptSettled: true },
          },
        ],
      };
    },
    currentLease: () => null,
  } as never;
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, projection: terminalProjection }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "scope");
      assert.match(err.message, /^Execution request is outside its dispatch scope\./u);
      return true;
    },
  );
});
