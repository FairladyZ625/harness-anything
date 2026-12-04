import { isRecord } from "./receipt-render-values.ts";

export function renderHumanAttentionReceipt(
  receipt: Record<string, unknown>,
  payload: Record<string, unknown> | null,
  fallback: (receipt: Record<string, unknown>) => string,
): string {
  if (!payload || payload.schema !== "human-attention/v1" || !Array.isArray(payload.people)) return fallback(receipt);
  return payload.people
    .map((person) => {
      if (!isRecord(person) || !isRecord(person.backlog) || !Array.isArray(person.windows))
        throw new TypeError("Human attention summary is invalid.");
      const backlog = person.backlog,
        lines = [
          `${String(person.personId)}: awaits=${String(backlog.awaits)} peerRequest=${String(backlog.peerRequest)} ` +
            `adjudicationReview=${String(backlog.adjudicationReview)} inbox=${String(backlog.inbox)}`,
        ];
      for (const window of person.windows) {
        if (
          !isRecord(window) ||
          !isRecord(window.responseWaitMs) ||
          !isRecord(window.responseIntervalMs) ||
          !isRecord(window.approvalIntervalMs)
        )
          throw new TypeError("Human attention window is invalid.");
        lines.push(
          `  ${String(window.days)}d interventions=${String(window.interventions)} ` +
            `perDay=${String(window.interventionsPerDay)} perWeek=${String(window.interventionsPerWeek)} ` +
            `waitMedianMs=${String(window.responseWaitMs.median)} waitP90Ms=${String(window.responseWaitMs.p90)} ` +
            `intervalMedianMs=${String(window.responseIntervalMs.median)} intervalP90Ms=${String(window.responseIntervalMs.p90)} ` +
            `approvalIntervalMedianMs=${String(window.approvalIntervalMs.median)} ` +
            `approvalIntervalP90Ms=${String(window.approvalIntervalMs.p90)}`,
        );
      }
      return lines.join("\n");
    })
    .join("\n");
}
