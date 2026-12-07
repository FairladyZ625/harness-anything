import { isRecord } from "./receipt-render-values.ts";

export function renderWorkSettlementReceipt(receipt: Record<string, unknown>): string | null {
  if (receipt.schema !== "work-settlement-receipt/v1" || !isRecord(receipt.work) || !Array.isArray(receipt.tasks))
    return null;
  const work = receipt.work;
  return [
    `work ${String(work.taskId)} [${String(work.status)}] ${String(work.title)}`,
    `tasks ${String(work.counts && isRecord(work.counts) ? work.counts.open : 0)} open · ${String(work.settled === true ? "settled" : "in progress")}`,
    ...receipt.tasks
      .filter(isRecord)
      .map((task) => `${String(task.taskId)} [${String(task.status)}] ${String(task.title)}`),
  ].join("\n");
}
