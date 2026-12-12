import { tokenUsageOutcomeWords, type AgentRuntimeTokenUsageOutcome } from "./client-view-status.ts";

export interface TokenUsageOutcomeEvidence {
  readonly reasonCode?: string | null;
  readonly classification?: string | null;
  readonly reason?: string | null;
  readonly stalledAt?: string | null;
  readonly spendCapExceeded?: boolean;
  readonly lossReason?: string | null;
}

const cappedReasonCodes = new Set(["runtime_spend_cap_exceeded", "capped", "max_attempts_exceeded"]);
const timedOutReasonCodes = new Set(["dispatch_stalled", "print_timeout", "timed_out"]);

function isCappedOutcomeEvidence(evidence: TokenUsageOutcomeEvidence): boolean {
  if (evidence.spendCapExceeded === true) return true;
  if (typeof evidence.reasonCode === "string" && cappedReasonCodes.has(evidence.reasonCode)) return true;
  for (const text of [evidence.reason, evidence.lossReason]) {
    if (typeof text !== "string" || text.length === 0) continue;
    if (
      /^Dispatch stopped at its token limit:/u.test(text) ||
      /^Runtime session lost: .*\b(?:token limit|spend cap|maxAttempts)\b/iu.test(text) ||
      /\b(?:runtime_spend_cap_exceeded|spendCapExceeded|max_attempts_exceeded)\b/iu.test(text) ||
      /\b(?:exceeded|reached|hit) (?:the )?(?:token limit|spend cap|maxAttempts|max attempts)\b/iu.test(text)
    )
      return true;
  }
  return false;
}

function isTimedOutOutcomeEvidence(evidence: TokenUsageOutcomeEvidence): boolean {
  if (typeof evidence.stalledAt === "string" && evidence.stalledAt.length > 0) return true;
  if (evidence.classification === "dispatch_stalled") return true;
  if (typeof evidence.reasonCode === "string" && timedOutReasonCodes.has(evidence.reasonCode)) return true;
  for (const text of [evidence.reason, evidence.lossReason]) {
    if (typeof text !== "string" || text.length === 0) continue;
    if (
      /^(?:Runtime session lost: )?Dispatch stalled after \d+ ms/u.test(text) ||
      /^agy print_timeout:/u.test(text) ||
      /^\[agy\] print timeout after /iu.test(text) ||
      /\b(?:dispatch_stalled|print_timeout|stallTimeoutMs)\b/u.test(text)
    )
      return true;
  }
  return false;
}

/** Map a lifecycle displayStatus plus truncation evidence to the token-usage outcome vocabulary.
 * Accepted deliveries (`succeeded`), explicit cancellations (`cancelled`), and live runs (`running`)
 * preserve their canonical state; non-delivered terminations with budget/attempt cap or timeout
 * evidence separate into `capped` and `timed_out` rather than polluting `failed` / `stopped`. */
export function resolveTokenUsageOutcome(
  displayStatus: string,
  evidence?: TokenUsageOutcomeEvidence,
): AgentRuntimeTokenUsageOutcome {
  if (
    displayStatus === "succeeded" ||
    displayStatus === "cancelled" ||
    displayStatus === "running" ||
    displayStatus === "capped" ||
    displayStatus === "timed_out"
  )
    return displayStatus;
  if (displayStatus === "failed" || displayStatus === "stopped" || displayStatus === "unknown") {
    if (evidence && isCappedOutcomeEvidence(evidence)) return "capped";
    if (evidence && isTimedOutOutcomeEvidence(evidence)) return "timed_out";
  }
  return tokenUsageOutcomeWords.includes(displayStatus as AgentRuntimeTokenUsageOutcome)
    ? (displayStatus as AgentRuntimeTokenUsageOutcome)
    : "unknown";
}
