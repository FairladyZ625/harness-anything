export function createWallClockReceipt(now = () => process.hrtime.bigint(), startedAt = now()) {
  return { now, startedAt };
}

export function readWallClockReceipt(receipt, taskStartedAt = receipt.startedAt) {
  const now = receipt.now();
  return {
    stepSeconds: Math.floor(Number(now - receipt.startedAt) / 1_000_000_000),
    taskElapsedSeconds: Math.floor(Number(now - taskStartedAt) / 1_000_000_000),
  };
}

export function renderWallClockReceipt(receipt, taskStartedAt = receipt.startedAt) {
  const { stepSeconds, taskElapsedSeconds } = readWallClockReceipt(receipt, taskStartedAt);
  return `[wall_clock: step=${stepSeconds}s | task_elapsed=${taskElapsedSeconds}s]`;
}
