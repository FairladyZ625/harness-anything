/**
 * Center judgment for a runtime that still holds a provider slot after its heartbeat stopped.
 * A fresh observation is not a zombie: the edge may still be writing. Physical stop is not
 * claimed here; callers release the slot as an abandonment with an explicit reason code.
 */

export const ownerCancelForceKillReasonCode = "owner_cancel_force_kill";

export const zombieReapReasonCodes = ["watchdog_hard_limit", "cancel_unacked"] as const;

export type ZombieReapReasonCode = (typeof zombieReapReasonCodes)[number];

export function isZombieReapReasonCode(value: string | undefined): value is ZombieReapReasonCode {
  return value === "watchdog_hard_limit" || value === "cancel_unacked";
}

/** Outcome that closes a slot without inventing process-group stop proof. */
export function isZombieReapOutcome(input: { readonly type: string }): boolean {
  const payload = outcomeFields(input);
  return (
    input.type === "runtime_session_outcome_observed" &&
    isZombieReapReasonCode(payload?.reasonCode) &&
    payload?.outcome === "cancelled" &&
    payload?.exitCode === null
  );
}

function outcomeFields(input: { readonly type: string }):
  | {
      readonly reasonCode?: string;
      readonly outcome?: string;
      readonly exitCode?: number | null;
    }
  | undefined {
  return (
    input as {
      readonly payload?: {
        readonly reasonCode?: string;
        readonly outcome?: string;
        readonly exitCode?: number | null;
      };
    }
  ).payload;
}

export interface RuntimeZombieReapFacts {
  readonly nowMs: number;
  readonly admittedAtMs: number;
  readonly lastObservedAtMs: number;
  readonly cancelRequestedAtMs: number | null;
  readonly hardLimitMs: number;
  readonly heartbeatStaleMs: number;
  readonly cancelUnackedMs: number;
}

/**
 * `cancel_unacked` wins when a recorded cancel has aged out and nothing was observed after it.
 * The hard ceiling applies only after the same heartbeat gap, so a session that is still
 * producing output is left alone.
 */
export function judgeRuntimeZombieReap(input: RuntimeZombieReapFacts): ZombieReapReasonCode | null {
  if (!Number.isFinite(input.nowMs) || !Number.isFinite(input.admittedAtMs) || !Number.isFinite(input.lastObservedAtMs))
    return null;
  if (!usableSpan(input.hardLimitMs) || !usableSpan(input.heartbeatStaleMs) || !usableSpan(input.cancelUnackedMs))
    return null;
  const idleMs = input.nowMs - input.lastObservedAtMs;
  if (idleMs < input.heartbeatStaleMs) return null;
  if (
    input.cancelRequestedAtMs !== null &&
    Number.isFinite(input.cancelRequestedAtMs) &&
    input.lastObservedAtMs <= input.cancelRequestedAtMs &&
    spanElapsed(input.nowMs - input.cancelRequestedAtMs, input.cancelUnackedMs)
  )
    return "cancel_unacked";
  if (spanElapsed(input.nowMs - input.admittedAtMs, input.hardLimitMs)) return "watchdog_hard_limit";
  return null;
}

function usableSpan(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function spanElapsed(elapsed: number, span: number): boolean {
  return elapsed >= span;
}

/** Reads the existing native print span (`120m`) without a second timeout declaration. */
export function nativePrintSpanMs(value: string): number {
  const match = /^(\d+)([smh])$/u.exec(value);
  if (!match) throw new Error(`Cannot read native print span ${value}`);
  const count = Number(match[1]);
  const unit = match[2];
  if (unit === "s") return count * 1000;
  if (unit === "m") return count * 60_000;
  return count * 3_600_000;
}
