import { parentPort, workerData } from "node:worker_threads";
import { Pool } from "pg";
import { startPgQuerySession } from "../../../storage/src/pg/pg-task-query-worker.ts";
import { explainNodes, tracedPgReads } from "../../../storage/test/postgres/pg-explain.fixture.ts";

const { connectionString, stats, ...session } = workerData;
const plans = [];
const pool = tracedPgReads(new Pool({ connectionString, max: 1 }), plans, (sql) => {
  Atomics.add(stats, 0, 1);
  if (/^SELECT watermark::text,schema_version/u.test(sql.trim())) Atomics.add(stats, 1, 1);
  if (/^(?:SAVEPOINT|ROLLBACK TO|RELEASE SAVEPOINT)/u.test(sql)) Atomics.add(stats, 2, 1);
  if (/^SELECT set_config/u.test(sql)) Atomics.add(stats, 3, 1);
  return (
    Atomics.load(stats, 4) &&
    /WITH RECURSIVE descendants|SELECT task_id,task_title|revision = ANY\(|SELECT entity_id, value FROM ha_projection_values|SELECT entity_id, workspace_revision FROM ha_projection_values/u.test(
      sql,
    )
  );
});
startPgQuerySession({ ...session, requestPort: parentPort }, pool, null, {
  onClose: () => {
    const scans = explainNodes(plans).filter((node) => node["Relation Name"]);
    parentPort.postMessage(scans.map((node) => [node["Relation Name"], node["Node Type"]]));
  },
});
