import { parentPort, workerData } from "node:worker_threads";
import { collectReplicaContentObjectsInProcess } from "./replica-generation.ts";

const input = workerData as {
  readonly root: string;
  readonly options?: { readonly graceMs?: number; readonly nowMs?: number };
};

const removed = await collectReplicaContentObjectsInProcess(input.root, input.options);
parentPort?.postMessage({ removed });
