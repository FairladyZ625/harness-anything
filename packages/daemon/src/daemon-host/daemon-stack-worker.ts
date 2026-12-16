import { Session } from "node:inspector";
import { parentPort } from "node:worker_threads";

// An in-process Inspector session does not expose a TCP port. Capture only function locations;
// automatic resume happens in this worker, which stays responsive when the main thread pauses.
// Keep the collector alive while Inspector waits for an interrupt in the main isolate.
parentPort!.ref();
const session = new Session(),
  scriptUrls = new Map<string, string>();
const PHASE_ENABLING = 0;
const PHASE_PAUSING = 1;
const PHASE_PAUSED_RESUMING = 2;
const PHASE_DISABLING = 3;
const PHASE_FINISHED = 4;
let phase = PHASE_ENABLING;
let cancelled = false;
let pauseSettled = false;

const disconnectAndFinish = (status: string, stack: unknown[] = []): void => {
  if (phase === PHASE_FINISHED) return;
  phase = PHASE_FINISHED;
  // Unwind out of any Inspector callback before disconnecting, then yield one turn before closing
  // parentPort so MainThreadInterface never hits a torn-down session handle on the main thread.
  setImmediate(() => {
    session.disconnect();
    setImmediate(() => {
      parentPort!.postMessage({ status, stack });
      parentPort!.close();
    });
  });
};

const disableAndFinish = (status: string, stack: unknown[] = []): void => {
  if (phase === PHASE_DISABLING || phase === PHASE_FINISHED) return;
  phase = PHASE_DISABLING;
  // Disable Debugger on the main thread and await its reply before disconnecting so V8 halts
  // Debugger.scriptParsed / Debugger.paused notifications before the worker tears down.
  session.post("Debugger.disable", () => disconnectAndFinish(status, stack));
};

parentPort!.on("message", (message: { readonly type?: string }) => {
  if (message?.type !== "cancel") return;
  cancelled = true;
  if (phase === PHASE_PAUSING && pauseSettled) disableAndFinish("unavailable_before_deadline");
});

session.on("Debugger.scriptParsed", ({ params }) => scriptUrls.set(params.scriptId, params.url));
session.on("Debugger.paused", ({ params }) => {
  if (phase !== PHASE_PAUSING) return;
  phase = PHASE_PAUSED_RESUMING;
  const stack = params.callFrames.slice(0, 32).map((frame) => ({
    functionName: frame.functionName,
    url: scriptUrls.get(frame.location.scriptId) ?? frame.url,
    lineNumber: frame.location.lineNumber,
    columnNumber: frame.location.columnNumber ?? 0,
  }));
  session.post("Debugger.resume", (error) => {
    if (cancelled) {
      disableAndFinish(error ? `resume_failed: ${error.message}` : "unavailable_before_deadline");
      return;
    }
    disableAndFinish(error ? `resume_failed: ${error.message}` : "captured", stack);
  });
});

session.connectToMainThread();
session.post("Debugger.enable", (error) => {
  if (phase !== PHASE_ENABLING) return;
  if (error) {
    disconnectAndFinish(`unavailable: ${error.message}`);
    return;
  }
  if (cancelled) {
    disableAndFinish("unavailable_before_deadline");
    return;
  }
  phase = PHASE_PAUSING;
  session.post("Debugger.pause", (pauseError) => {
    pauseSettled = true;
    if (phase !== PHASE_PAUSING) return;
    if (pauseError) {
      disableAndFinish(cancelled ? "unavailable_before_deadline" : `unavailable: ${pauseError.message}`);
      return;
    }
    if (cancelled) disableAndFinish("unavailable_before_deadline");
  });
});
