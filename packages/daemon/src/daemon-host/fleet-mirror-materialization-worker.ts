import path from "node:path";
import { isMainThread, parentPort, Worker, type WorkerOptions } from "node:worker_threads";
import { consumeKnownError } from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { applyFleetMirrorCut, type FleetConflictTrigger, type FleetMirrorApplyResult } from "./fleet-edge-mirror.ts";

export interface FleetMirrorMaterializationInput {
  readonly viewRoot: string;
  readonly repoId: string;
  readonly workspaceRoot: string;
  readonly trigger?: FleetConflictTrigger | "replica-confirmed";
  readonly viewId?: string;
  readonly changedPaths?: readonly string[];
}

type WorkerRequest = FleetMirrorMaterializationInput & { readonly kind: "materialize" };
type WorkerResponse =
  | { readonly kind: "result"; readonly result: FleetMirrorApplyResult }
  | {
      readonly kind: "error";
      readonly name: string;
      readonly message: string;
      readonly code?: string;
      readonly dirtyPaths?: readonly string[];
    };

const materializationWorkerConcurrency = daemonRuntimePolicy.defaultValue.daemon.mirrorMaterializationConcurrency;
let activeMaterializationWorkers = 0;
const waitingMaterializations: (() => void)[] = [];

function withMaterializationWorkerSlot<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeMaterializationWorkers += 1;
      void Promise.resolve()
        .then(work)
        .finally(() => {
          activeMaterializationWorkers -= 1;
          const next = waitingMaterializations.shift();
          if (next) next();
        })
        .then(resolve, reject);
    };
    if (activeMaterializationWorkers < materializationWorkerConcurrency) start();
    else waitingMaterializations.push(start);
  });
}

export function applyFleetMirrorCutInWorker(
  input: FleetMirrorMaterializationInput,
  spawnWorker: new (url: string | URL, options: WorkerOptions) => Worker = Worker,
): Promise<FleetMirrorApplyResult> {
  return withMaterializationWorkerSlot(() => runFleetMirrorMaterializationWorker(input, spawnWorker));
}

function runFleetMirrorMaterializationWorker(
  input: FleetMirrorMaterializationInput,
  spawnWorker: new (url: string | URL, options: WorkerOptions) => Worker,
): Promise<FleetMirrorApplyResult> {
  const worker = new spawnWorker(
    new URL(`./fleet-mirror-materialization-worker${path.extname(import.meta.filename)}`, import.meta.url),
    {
      name: "fleet-mirror-mat",
      workerData: { kind: "fleet-mirror-materialization" },
      execArgv: process.execArgv.filter(
        (argument) => argument === "--experimental-strip-types" || argument === "--enable-source-maps",
      ),
    },
  );
  return new Promise<FleetMirrorApplyResult>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, result?: FleetMirrorApplyResult) => {
      if (settled) return;
      settled = true;
      void worker
        .terminate()
        .catch(consumeKnownError)
        .then(() => {
          if (error) reject(error);
          else resolve(result!);
        });
    };
    worker.once("message", (message: WorkerResponse) => {
      if (message.kind === "result") finish(undefined, message.result);
      else
        finish(
          Object.assign(new Error(message.message), {
            name: message.name,
            ...(message.code ? { code: message.code } : {}),
            ...(message.dirtyPaths ? { dirtyPaths: message.dirtyPaths } : {}),
          }),
        );
    });
    worker.once("error", (error) => finish(error));
    worker.once("exit", (code) => {
      if (!settled) finish(new Error(`fleet mirror materialization worker exited ${code} without a result`));
    });
    worker.postMessage({ kind: "materialize", ...input } satisfies WorkerRequest);
  });
}

if (!isMainThread) {
  parentPort?.on("message", (message: WorkerRequest) => {
    try {
      const { viewRoot, repoId, workspaceRoot, trigger = "replica-confirmed", viewId, changedPaths } = message;
      const result = applyFleetMirrorCut(viewRoot, repoId, workspaceRoot, trigger, {
        ...(viewId !== undefined ? { viewId } : {}),
        changedPaths,
      });
      parentPort?.postMessage({ kind: "result", result } satisfies WorkerResponse);
    } catch (error) {
      consumeKnownError(error);
      const value = error instanceof Error ? error : new Error(String(error));
      parentPort?.postMessage({
        kind: "error",
        name: value.name,
        message: value.message,
        ...(typeof (value as Error & { code?: unknown }).code === "string"
          ? { code: (value as Error & { code: string }).code }
          : {}),
        ...(Array.isArray((value as Error & { dirtyPaths?: unknown }).dirtyPaths)
          ? { dirtyPaths: (value as Error & { dirtyPaths: readonly string[] }).dirtyPaths }
          : {}),
      } satisfies WorkerResponse);
    }
  });
}
