// Preload in the actual reader isolates, where closeout would spawn Git and read annotations.
// Count method names only. Never copy a worker payload, path, environment or SQL parameter.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import threads, {
  getEnvironmentData,
  isMainThread,
  MessagePort,
  setEnvironmentData,
  Worker,
} from "node:worker_threads";

const key = "fleet-overview-cost";
const counters = isMainThread ? new Int32Array(new SharedArrayBuffer(262144)) : getEnvironmentData(key);
const names = ["git", "files", "directories", "annotations", "readerIPC", "pgIPC"];
const increment = (index) => Atomics.add(counters, index, 1);

function instrument() {
  const restore = [];
  for (const method of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) {
    const original = childProcess[method];
    restore.push(() => {
      childProcess[method] = original;
    });
    childProcess[method] = function (file, ...args) {
      if (/(?:^|[/\\])git(?:\.exe)?(?:\s|$)/iu.test(file)) increment(0);
      return original.call(this, file, ...args);
    };
  }
  for (const target of [fs, fs.promises])
    for (const method of [
      "readFile",
      "readFileSync",
      "open",
      "openSync",
      "readdir",
      "readdirSync",
      "stat",
      "statSync",
      "existsSync",
      "lstat",
      "lstatSync",
      "access",
      "accessSync",
    ]) {
      const original = target[method];
      if (!original) continue;
      restore.push(() => {
        target[method] = original;
      });
      target[method] = function (file, ...args) {
        increment(method.startsWith("readdir") ? 2 : 1);
        if (String(file).endsWith("decision-annotations.json")) increment(3);
        return original.call(this, file, ...args);
      };
    }
  const send = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...args) {
    if (["begin", "end", "query", "single", "canonical"].includes(message?.op)) {
      const offset = 32 + increment(5) * 64;
      if (offset + 64 <= counters.byteLength)
        Buffer.from(counters.buffer, offset, 64).write(message.method ?? message.op);
    }
    return send.call(this, message, ...args);
  };
  syncBuiltinESMExports();
  return () => {
    for (const reset of restore) reset();
    MessagePort.prototype.postMessage = send;
  };
}

if (!isMainThread && counters) instrument();

export function installOverviewProbe(t) {
  const readerMethods = [];
  setEnvironmentData(key, counters);
  threads.Worker = class extends Worker {
    constructor(url, options) {
      super(
        url,
        ["repo-reader", "pg-query-host"].includes(options?.name)
          ? { ...options, execArgv: [...options.execArgv, "--import=" + import.meta.url] }
          : options,
      );
    }
    postMessage(message, ...args) {
      if (message?.payload?.readerId) {
        increment(4);
        readerMethods.push(message.payload.method);
      }
      return super.postMessage(message, ...args);
    }
  };
  const restore = instrument();
  t.after(() => {
    restore();
    threads.Worker = Worker;
    setEnvironmentData(key, undefined);
    syncBuiltinESMExports();
  });
  return {
    reset: () => {
      counters.fill(0);
      readerMethods.length = 0;
    },
    snapshot: () => ({
      readerMethods: [...readerMethods],
      ...Object.fromEntries(names.map((name, i) => [name, Atomics.load(counters, i)])),
      methods: Array.from(
        { length: Math.min(counters[5], Math.floor((counters.byteLength - 32) / 64)) },
        (_, i) =>
          Buffer.from(counters.buffer, 32 + i * 64, 64)
            .toString()
            .split("\0")[0],
      ),
    }),
  };
}
