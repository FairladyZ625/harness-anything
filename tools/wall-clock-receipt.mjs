export function createWallClockReceipt(
  now = () => process.hrtime.bigint(),
  startedAt = now(),
  taskStartedAtEpochMs = Date.now(),
  nowEpochMs = () => Date.now(),
) {
  return { now, startedAt, taskStartedAtEpochMs, nowEpochMs };
}

export function readWallClockReceipt(receipt, taskStartedAt = receipt.taskStartedAtEpochMs) {
  const now = receipt.now();
  return {
    stepSeconds: Math.floor(Number(now - receipt.startedAt) / 1_000_000_000),
    taskElapsedSeconds: Math.floor((receipt.nowEpochMs() - taskStartedAt) / 1_000),
  };
}

export function renderWallClockReceipt(receipt, taskStartedAt = receipt.taskStartedAtEpochMs) {
  const { stepSeconds, taskElapsedSeconds } = readWallClockReceipt(receipt, taskStartedAt);
  return `[wall_clock: step=${stepSeconds}s | task_elapsed=${taskElapsedSeconds}s]`;
}
