import { parentPort, workerData } from "node:worker_threads";
import { listLedgerClaimedContentObjectsInWorker } from "./fleet-basebackup-hotset.ts";

const sha256s = listLedgerClaimedContentObjectsInWorker(workerData as string);
parentPort?.postMessage(sha256s);
