import assert from "node:assert/strict";
import { canonicalEventCut, canonicalLedgerCut } from "@harness-anything/kernel";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { makeTaskEventStore, makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { initRepo } from "../../../storage/test/store/task-event-store.fixtures.ts";
import { seedReadLedger, READ_HISTORY_BATCH_SIZE } from "./g38-read-ledger.mjs";
import { installReadProbe, resetReadProbe, snapshotReadProbe } from "./g38-read-probe.mjs";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

// The wait below covers fixture construction, including the 34k-output seed, not a query:
// the 34k seed alone builds in ~49s locally. CI steps for this shard succeeded at
// 101–134s and failed at ~145s with this wait as the reported error; 120s was too close
// to the observed build time. 240s is a 3.4x allowance and stays under the workflow's
// 5-minute step timeout, which remains the outer hang guard.
const FIXTURE_WAIT_TIMEOUT_MS = 240_000;

export async function openReadBackend(backend, dimension, size, { lowVisibility = false, allVisible = false } = {}) {
  // Install before opening any measured connection, including canonical point readers.
  installReadProbe();
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-g38-read-"));
  initRepo(rootDir);
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: parity\nsettings: {}\n",
  );
  if (backend === "sqlite") {
    const migrating = performance.now();
    let store = makeTaskEventStore({ repoId: "g38-read", rootDir });
    try {
      const writing = performance.now();
      let collecting = false;
      const history = [];
      const seeded = await seedReadLedger(
        {
          append: (bundle) => (collecting ? history.push(bundle) : store.append(bundle)),
          beginHistory: () => {
            collecting = true;
          },
        },
        dimension,
        size,
      );
      // Keep a historical command's own result bounded as the repository grows.
      // One all-history command makes receipt hydration an additional growing input.
      for (let offset = 0; offset < history.length; offset += READ_HISTORY_BATCH_SIZE) {
        const batch = history.slice(offset, offset + READ_HISTORY_BATCH_SIZE),
          terminal = batch.pop();
        store.append({ ...terminal, preceding: batch });
      }
      assert.equal(
        store.readHead()?.revision,
        seeded.baseRevision + seeded.growth,
        "SQLite fixture did not seed the committed collection size",
      );
      await store.drain();
      const projecting = performance.now();
      store = makeTaskEventReader({ repoId: "g38-read", rootDir });
      let projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.rebuild();
      installReadProbe();
      return {
        rootDir,
        phases: {
          migrationMs: writing - migrating,
          writeMs: projecting - writing,
          projectionMs: performance.now() - projecting,
          analyzeMs: 0,
        },
        get projection() {
          return projection;
        },
        get store() {
          return store;
        },
        openReader: async () => {
          projection.close();
          await store.drain();
          store = makeTaskEventReader({ repoId: "g38-read", rootDir });
          projection = makeTaskProjection({ rootDir, eventStore: store });
        },
        reset: resetReadProbe,
        snapshot: snapshotReadProbe,
        close: async () => {
          projection.close();
          await store.drain();
          removeTempRepository(rootDir);
        },
      };
    } catch (error) {
      await store.drain();
      removeTempRepository(rootDir);
      throw error;
    }
  }
  const state = new Int32Array(new SharedArrayBuffer(4)),
    { port1, port2 } = new MessageChannel(),
    worker = new Worker(new URL("./g38-read-pg-worker.mjs", import.meta.url), {
      workerData: { state, responsePort: port2, dimension, size, rootDir, lowVisibility, allVisible },
      transferList: [port2],
      execArgv: [],
    });
  worker.on("error", () => {}); // wait() reports the terminal error to the synchronous caller.
  const wait = () => {
    if (Atomics.wait(state, 0, 0, FIXTURE_WAIT_TIMEOUT_MS) === "timed-out")
      throw new Error(`G38 PG fixture timed out after ${FIXTURE_WAIT_TIMEOUT_MS / 1000}s`);
    const response = receiveMessageOnPort(port1)?.message;
    if (!response) throw new Error("G38 PG fixture returned no response");
    if (response.error) throw Object.assign(new Error(response.error.message), response.error);
    return response.result;
  };
  const request = (method, ...args) => {
    Atomics.store(state, 0, 0);
    worker.postMessage({ method, args });
    return wait();
  };
  try {
    const phases = wait();
    installReadProbe();
    const projection = new Proxy(
        {},
        { get: (_, key) => (key === "path" ? "postgres:read-fixture" : (...args) => request(key, ...args)) },
      ),
      canonical = (operation, extra = {}) => request("canonical", { operation, ...extra }),
      store = {
        readHead: () => canonical("head"),
        currentCut: () => canonicalLedgerCut("g38-read", canonical("head")),
        currentCommit: () => null,
        ledgerMetadata: () => ({ repoId: "g38-read", generation: 3, revision: canonical("head")?.revision ?? 0 }),
        publication: (event) => ({ commitSha: null, cut: canonicalEventCut("g38-read", event) }),
        canonicalRef: "postgres:canonical",
        read: () => canonical("stream"),
        readEvents: (afterRevision, limit, query) => canonical("events", { afterRevision, limit, query }),
        readEvent: (value) => canonical("event", { key: "op_id", value }),
        readEventById: (value) => canonical("event", { key: "event_id", value }),
        queryEvents: (query) => canonical("events", { query }),
        readEventAtRevision: (value) => canonical("event", { key: "revision", value }),
        readBatch: (cursor, maxItems) => canonical("batch", { cursor, maxItems }),
        readEventWindow: (query) => canonical("window", { query }),
        readContentBlob: (sha256) => canonical("content", { sha256 }),
        readContentBlobRange: (sha256, offset, maxBytes) => canonical("content-range", { sha256, offset, maxBytes }),
        readContentBlobSize: (sha256) => canonical("content-size", { sha256 }),
        drain: async () => {},
      };
    return {
      rootDir,
      phases,
      openReader: () => request("openReader"),
      projection,
      store,
      reset: () => {
        request("reset");
        resetReadProbe();
      },
      snapshot: () => {
        const remote = request("snapshot"),
          local = snapshotReadProbe();
        return Object.fromEntries(Object.keys(local).map((key) => [key, local[key] + remote[key]]));
      },
      close: async () => {
        try {
          request("close");
        } finally {
          port1.close();
          await worker.terminate();
          removeTempRepository(rootDir);
        }
      },
    };
  } catch (error) {
    port1.close();
    await worker.terminate();
    removeTempRepository(rootDir);
    throw error;
  }
}
