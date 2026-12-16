import { parentPort } from "node:worker_threads";
import {
  collectReplicaContentObjectsInProcessWithSummary,
  type ReplicaObjectGcWorkerInbound,
  type ReplicaObjectGcWorkerOutbound,
} from "./replica-generation.ts";

if (parentPort) {
  parentPort.on("message", (message: ReplicaObjectGcWorkerInbound) => {
    if (message.kind === "close") {
      parentPort?.close();
      return;
    }
    void collectReplicaContentObjectsInProcessWithSummary(message.root, message.options).then(
      (result) => {
        parentPort?.postMessage({ id: message.id, kind: "result", result } satisfies ReplicaObjectGcWorkerOutbound);
      },
      (error: unknown) => {
        const value = error instanceof Error ? error : new Error(String(error));
        const code =
          typeof (value as Error & { code?: unknown }).code === "string"
            ? (value as Error & { code: string }).code
            : undefined;
        parentPort?.postMessage({
          id: message.id,
          kind: "error",
          name: value.name,
          message: value.message,
          ...(code !== undefined ? { code } : {}),
        } satisfies ReplicaObjectGcWorkerOutbound);
      },
    );
  });
}
