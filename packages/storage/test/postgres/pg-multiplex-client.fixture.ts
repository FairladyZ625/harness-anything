import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { createPgTaskQueryReader } from "../../src/pg/pg-task-query-reader.ts";

let hosts = 0;
process.on("worker", () => hosts++);
const reader = createPgTaskQueryReader(workerData.options);
try {
  parentPort!.postMessage("ready");
  await once(parentPort!, "message");
  for (let i = 0; i < 32; i++) {
    if (workerData.mode === "write") reader.maintainRelationCycleAuditPage();
    else if (workerData.mode === "replicate") reader.replication("head");
    else if (i % 2 === 0) reader.readOne("readRuntimeSession", ["missing"]);
    else reader.withSession((q) => q.readCut());
  }
  parentPort!.postMessage({ hosts, completed: 32 });
} finally {
  reader.close();
}
