import { Session } from "node:inspector";
import { parentPort } from "node:worker_threads";

// An in-process Inspector session does not expose a TCP port. Capture only function locations;
// automatic resume happens in this worker, which stays responsive when the main thread pauses.
// Keep the collector alive while Inspector waits for an interrupt in the main isolate.
parentPort!.ref();
const session = new Session(),
  scriptUrls = new Map<string, string>();
let finished = false;
const finish = (status: string, stack: unknown[] = []): void => {
  if (finished) return;
  finished = true;
  // Disconnect the cross-thread Inspector session before notifying the parent or closing the port
  // so the diagnostics worker never tears down this isolate while MainThreadInterface is still bound.
  session.disconnect();
  parentPort!.postMessage({ status, stack });
  parentPort!.close();
};
parentPort!.on("message", (message: { readonly type?: string }) => {
  if (message?.type === "cancel") finish("unavailable_before_deadline");
});
session.on("Debugger.scriptParsed", ({ params }) => scriptUrls.set(params.scriptId, params.url));
session.on("Debugger.paused", ({ params }) => {
  if (finished) return;
  const stack = params.callFrames.slice(0, 32).map((frame) => ({
    functionName: frame.functionName,
    url: scriptUrls.get(frame.location.scriptId) ?? frame.url,
    lineNumber: frame.location.lineNumber,
    columnNumber: frame.location.columnNumber ?? 0,
  }));
  session.post("Debugger.resume", (error) => {
    finish(error ? `resume_failed: ${error.message}` : "captured", stack);
  });
});
session.connectToMainThread();
session.post("Debugger.enable", (error) => {
  if (finished) return;
  if (error) {
    finish(`unavailable: ${error.message}`);
    return;
  }
  session.post("Debugger.pause", (pauseError) => {
    if (finished) return;
    if (pauseError) finish(`unavailable: ${pauseError.message}`);
  });
});
