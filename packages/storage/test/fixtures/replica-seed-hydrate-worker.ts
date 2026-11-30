import { parentPort, workerData } from "node:worker_threads";
import type { BaseBackupMetadata } from "../../src/fleet-basebackup.ts";
import { hydrateReplicaSeed } from "../../src/fleet-replica-seed.ts";

const input = workerData as {
  readonly rootDir: string;
  readonly metadata: BaseBackupMetadata;
};
const before = process.memoryUsage();
let peakExternal = before.external;
const timer = setInterval(() => {
  const external = process.memoryUsage().external;
  if (external > peakExternal) peakExternal = external;
}, 1);
try {
  await hydrateReplicaSeed(input.rootDir, input.metadata, { suspendBeforePublish: true });
} finally {
  clearInterval(timer);
}
parentPort!.postMessage({ externalDelta: peakExternal - before.external });
