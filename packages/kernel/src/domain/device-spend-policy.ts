/**
 * Pure domain policies for device-level cumulative spend caps (dec_F01770FD0DCF72683B7C4C7A47 CH8)
 * and low-quality submission circuit-breaker protection against Review DoS.
 */

export interface DeviceSpendLimit {
  /** Maximum cumulative tokens (input + output) for one device; null disables the token cap. */
  readonly maxTokens: number | null;
  /** Maximum cumulative model spend in USD for one device; null disables the USD cap. */
  readonly maxCostUsd: number | null;
}

interface DeviceSpendUsage {
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly dispatches: number;
  readonly usageReportedDispatches: number;
}

type DeviceSpendLimitDimension = "tokens" | "cost_usd";

export interface DeviceSpendStatus {
  readonly nodeId: string;
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly overageTokens: number;
  readonly usedCostUsd: number;
  readonly maxCostUsd: number | null;
  readonly overageCostUsd: number;
  readonly dispatches: number;
  readonly usageReportedDispatches: number;
  readonly exceeded: boolean;
  readonly exceededBy: readonly DeviceSpendLimitDimension[];
}

export interface DeviceSpendRefusal {
  readonly code: "device_spend_cap_exceeded";
  readonly message: string;
  readonly status: DeviceSpendStatus;
}

interface SubmissionCircuitBreakerWindowPolicy {
  /** Maximum changes_requested verdicts allowed within windowMs; 0 disables sliding-window trip. */
  readonly maxReturns: number;
  readonly windowMs: number;
}

type SubmissionCircuitBreakerReason = "return_budget_exhausted" | "high_frequency_returns";

export interface SubmissionCircuitBreakerEvaluation {
  readonly tripped: boolean;
  readonly reason: SubmissionCircuitBreakerReason | null;
  readonly returnedCount: number;
  readonly returnBudget: number;
  readonly recentReturnedCount: number;
  readonly windowMaxReturns: number;
  readonly windowMs: number;
  readonly message: string | null;
}

const DEFAULT_SUBMISSION_CIRCUIT_BREAKER_WINDOW_MINUTES = 60;

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4).replace(/0+$/u, "").replace(/\.$/u, ".00")}`;
}

export function deviceSpendLimitFromSettings(
  runtime?: {
    readonly deviceUsageLimit?: number;
    readonly deviceSpendLimitCents?: number;
  } | null,
): DeviceSpendLimit {
  const rawTokens = runtime?.deviceUsageLimit ?? 0,
    rawCents = runtime?.deviceSpendLimitCents ?? 0;
  return {
    maxTokens: Number.isSafeInteger(rawTokens) && rawTokens > 0 ? rawTokens : null,
    maxCostUsd: Number.isSafeInteger(rawCents) && rawCents > 0 ? roundUsd(rawCents / 100) : null,
  };
}

export function hasDeviceSpendLimit(limit: DeviceSpendLimit): boolean {
  return limit.maxTokens !== null || limit.maxCostUsd !== null;
}

/**
 * Evaluate cumulative device spend against configured token and USD caps.
 * Per dec_F01770FD0DCF72683B7C4C7A47 CH8, an uninterruptible external CLI run may overshoot
 * the cap slightly; overage is honestly preserved and all subsequent calls are refused.
 */
export function evaluateDeviceSpendStatus(
  nodeId: string,
  usage: DeviceSpendUsage,
  limit: DeviceSpendLimit,
): DeviceSpendStatus {
  const usedTokens = Math.max(0, usage.totalTokens),
    usedCostUsd = roundUsd(Math.max(0, usage.costUsd)),
    tokenExceeded = limit.maxTokens !== null && usedTokens >= limit.maxTokens,
    costExceeded = limit.maxCostUsd !== null && usedCostUsd >= limit.maxCostUsd,
    overageTokens = limit.maxTokens !== null ? Math.max(0, usedTokens - limit.maxTokens) : 0,
    overageCostUsd = limit.maxCostUsd !== null ? Math.max(0, roundUsd(usedCostUsd - limit.maxCostUsd)) : 0,
    exceededBy: DeviceSpendLimitDimension[] = [];
  if (tokenExceeded) exceededBy.push("tokens");
  if (costExceeded) exceededBy.push("cost_usd");
  return {
    nodeId,
    usedTokens,
    maxTokens: limit.maxTokens,
    overageTokens,
    usedCostUsd,
    maxCostUsd: limit.maxCostUsd,
    overageCostUsd,
    dispatches: Math.max(0, usage.dispatches),
    usageReportedDispatches: Math.max(0, usage.usageReportedDispatches),
    exceeded: exceededBy.length > 0,
    exceededBy,
  };
}

export function deviceSpendBudgetRefusal(status: DeviceSpendStatus): DeviceSpendRefusal | null {
  if (!status.exceeded) return null;
  const parts: string[] = [];
  if (status.exceededBy.includes("tokens") && status.maxTokens !== null) {
    const overage = status.overageTokens > 0 ? ` (overage +${status.overageTokens} tokens)` : "";
    parts.push(`${status.usedTokens}/${status.maxTokens} tokens${overage}`);
  }
  if (status.exceededBy.includes("cost_usd") && status.maxCostUsd !== null) {
    const overage = status.overageCostUsd > 0 ? ` (overage +${formatUsd(status.overageCostUsd)})` : "";
    parts.push(`${formatUsd(status.usedCostUsd)}/${formatUsd(status.maxCostUsd)}${overage}`);
  }
  return {
    code: "device_spend_cap_exceeded",
    message:
      `Device ${status.nodeId} exceeded its cumulative spend limit (${parts.join(", ")}). ` +
      "Further model dispatches and automatic task claims from this device are refused until an administrator raises the limit.",
    status,
  };
}

export function submissionCircuitBreakerWindowFromSettings(
  review?: {
    readonly circuitBreakerMaxReturns?: number;
    readonly circuitBreakerWindowMinutes?: number;
  } | null,
): SubmissionCircuitBreakerWindowPolicy {
  const rawMax = review?.circuitBreakerMaxReturns ?? 0,
    rawMinutes = review?.circuitBreakerWindowMinutes ?? DEFAULT_SUBMISSION_CIRCUIT_BREAKER_WINDOW_MINUTES;
  return {
    maxReturns: Number.isSafeInteger(rawMax) && rawMax > 0 ? rawMax : 0,
    windowMs:
      (Number.isSafeInteger(rawMinutes) && rawMinutes >= 1
        ? rawMinutes
        : DEFAULT_SUBMISSION_CIRCUIT_BREAKER_WINDOW_MINUTES) * 60_000,
  };
}

/**
 * Determine whether a task's automatic review dispatch must be suspended because it has
 * exhausted its rework returnBudget or triggered high-frequency changes_requested returns.
 */
export function evaluateSubmissionCircuitBreaker(input: {
  readonly taskId: string;
  readonly executions: readonly { readonly executionId: string; readonly state: string }[];
  readonly reviews: readonly {
    readonly executionId: string;
    readonly verdict: string;
    readonly reviewedAt: string;
  }[];
  readonly returnBudget: number;
  readonly currentSubmittedExecutionId?: string | null;
  readonly nowIso: string;
  readonly window?: SubmissionCircuitBreakerWindowPolicy;
}): SubmissionCircuitBreakerEvaluation {
  const window = input.window ?? {
      maxReturns: 0,
      windowMs: DEFAULT_SUBMISSION_CIRCUIT_BREAKER_WINDOW_MINUTES * 60_000,
    },
    closedReturnedCount = input.executions.filter((execution) => execution.state === "changes_requested").length,
    currentSubmittedHasChangesRequested =
      typeof input.currentSubmittedExecutionId === "string" &&
      input.reviews.some(
        (review) =>
          review.executionId === input.currentSubmittedExecutionId && review.verdict === "changes_requested",
      ),
    returnBudgetExhausted =
      closedReturnedCount > input.returnBudget ||
      (closedReturnedCount >= input.returnBudget && currentSubmittedHasChangesRequested),
    nowMs = Date.parse(input.nowIso),
    windowStartMs = Number.isFinite(nowMs) ? nowMs - window.windowMs : Number.NEGATIVE_INFINITY,
    recentReturnedCount = input.reviews.filter((review) => {
      if (review.verdict !== "changes_requested") return false;
      const reviewedMs = Date.parse(review.reviewedAt);
      return Number.isFinite(reviewedMs) && reviewedMs >= windowStartMs;
    }).length,
    highFrequencyTripped = window.maxReturns > 0 && recentReturnedCount >= window.maxReturns,
    tripped = returnBudgetExhausted || highFrequencyTripped,
    reason: SubmissionCircuitBreakerReason | null = returnBudgetExhausted
      ? "return_budget_exhausted"
      : highFrequencyTripped
        ? "high_frequency_returns"
        : null,
    returnedCount = closedReturnedCount + (currentSubmittedHasChangesRequested ? 1 : 0);

  if (!tripped || reason === null) {
    return {
      tripped: false,
      reason: null,
      returnedCount,
      returnBudget: input.returnBudget,
      recentReturnedCount,
      windowMaxReturns: window.maxReturns,
      windowMs: window.windowMs,
      message: null,
    };
  }
  const message =
    reason === "return_budget_exhausted"
      ? `Task ${input.taskId} reached its rework return budget (${closedReturnedCount}/${input.returnBudget} returned cuts with changes_requested); ` +
        "automatic review dispatch is suspended and awaits owner adjudication."
      : `Task ${input.taskId} triggered the submission circuit breaker (${recentReturnedCount}/${window.maxReturns} changes_requested reviews within ${Math.round(window.windowMs / 60_000)}m); ` +
        "automatic review dispatch is suspended and awaits owner adjudication.";
  return {
    tripped: true,
    reason,
    returnedCount,
    returnBudget: input.returnBudget,
    recentReturnedCount,
    windowMaxReturns: window.maxReturns,
    windowMs: window.windowMs,
    message,
  };
}

export function submissionCircuitBreakerAwaitRationale(
  taskId: string,
  evaluation: Pick<
    SubmissionCircuitBreakerEvaluation,
    "reason" | "returnedCount" | "returnBudget" | "recentReturnedCount" | "windowMaxReturns" | "windowMs"
  >,
): string {
  if (evaluation.reason === "high_frequency_returns") {
    return (
      `Submission circuit breaker tripped for ${taskId}: ${evaluation.recentReturnedCount}/${evaluation.windowMaxReturns} ` +
      `changes_requested reviews within ${Math.round(evaluation.windowMs / 60_000)}m. ` +
      `Automatic review dispatch is suspended; owner adjudication required (ha task rework ${taskId} --reason <why> or supersede).`
    );
  }
  return (
    `Submission circuit breaker tripped for ${taskId}: rework return budget exhausted (${evaluation.returnedCount} returns, budget ${evaluation.returnBudget}). ` +
    `Automatic review dispatch is suspended; owner adjudication required (ha task rework ${taskId} --reason <why> or supersede).`
  );
}
