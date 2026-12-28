// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import type { MessagePort, Worker } from "node:worker_threads";
import { connectRepoWriterHost } from "../src/daemon-host/repo-writer-host.ts";
import { REPO_WRITER_PROTOCOL_VERSION, type RepoWriterBootstrapV1 } from "../src/daemon-host/repo-writer-protocol.ts";

function fakeBootstrap(repoId: string): RepoWriterBootstrapV1 {
  return {
    schema: "harness-repo-writer-bootstrap/v1",
    protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
    config: {
      repoId,
      rootDir: `/tmp/${repoId}`,
      ownerId: "test-owner",
    },
    capabilities: {
      now: true,
      killpoint: false,
      shouldStop: false,
      runtimeInstances: false,
      authorizationCenter: false,
      identitySession: false,
      prepareRuntimeLaunch: false,
      reclaimRuntimeTempDirectory: false,
      listRuntimeTempSessionIds: false,
      reclaimSettledRuntimeTempDirectories: false,
      prepareDaemonGitEnvironment: false,
      runtimeLaunch: false,
      runtimeSignal: false,
    },
  };
}

class FakeWorker extends EventEmitter {
  posted: unknown[] = [];
  throwOnPost = false;
  terminated = 0;
  postMessage(message: unknown) {
    if (this.throwOnPost) throw new Error("worker postMessage failed");
    this.posted.push(message);
  }
  terminate() {
    this.terminated += 1;
    return Promise.resolve(0);
  }
}

test("connectRepoWriterHost passes a host-owned syncState SAB and wakes both syncState and commitState on writer exit", (t) => {
  const writer = new FakeWorker(),
    host = new FakeWorker();
  connectRepoWriterHost(writer as unknown as Worker, fakeBootstrap("sync-wake-exit"), {
    createHost: () => host as unknown as Worker,
  });
  assert.equal(host.posted.length, 1);
  const posted = host.posted[0] as { bootstrap: RepoWriterBootstrapV1; port: MessagePort };
  t.after(() => {
    posted.port.close();
    writer.emit("exit", 0);
  });
  assert.ok(posted.bootstrap.syncState instanceof SharedArrayBuffer, "bootstrap must include host-owned syncState");
  assert.ok(posted.bootstrap.commitState instanceof SharedArrayBuffer, "bootstrap must include host-owned commitState");
  const syncView = new Int32Array(posted.bootstrap.syncState),
    commitView = new Int32Array(posted.bootstrap.commitState);
  assert.equal(Atomics.load(syncView, 2), 1, "syncState alive flag starts at 1");
  assert.equal(Atomics.load(commitView, 1), 1, "commitState alive flag starts at 1");

  // Simulate an in-flight syncCapability waiting on syncView[0] === 0 when writer exits.
  Atomics.store(syncView, 0, 0);
  Atomics.store(commitView, 0, 0);
  writer.emit("exit", 1);

  assert.equal(Atomics.load(syncView, 2), 0, "syncState alive flag flips to 0 on writer exit");
  assert.equal(Atomics.load(syncView, 0), -1, "waiting syncState wakes with -1 on writer exit");
  assert.equal(Atomics.load(commitView, 1), 0, "commitState alive flag flips to 0 on writer exit");
  assert.equal(Atomics.load(commitView, 0), -1, "waiting commitState wakes with -1 on writer exit");
});

test("connectRepoWriterHost wakes commitState when forwarding canonical-commit/v1 to writer throws", async (t) => {
  const writer = new FakeWorker(),
    host = new FakeWorker(),
    errors: Error[] = [];
  writer.throwOnPost = true;
  writer.on("error", (error: Error) => errors.push(error));
  connectRepoWriterHost(writer as unknown as Worker, fakeBootstrap("commit-post-throw"), {
    createHost: () => host as unknown as Worker,
  });
  const posted = host.posted[0] as { bootstrap: RepoWriterBootstrapV1; port: MessagePort },
    commitView = new Int32Array(posted.bootstrap.commitState!);
  const responseChannel = new MessageChannel();
  t.after(() => {
    responseChannel.port1.close();
    posted.port.close();
    writer.emit("exit", 0);
  });
  Atomics.store(commitView, 0, 0);
  const surfaced = once(writer, "error");

  posted.port.postMessage(
    {
      schema: "canonical-commit/v1",
      request: { operation: "close" },
      state: commitView,
      response: responseChannel.port2,
    },
    [responseChannel.port2],
  );
  await surfaced;
  assert.equal(Atomics.load(commitView, 0), -1, "throwing nativePost must wake waiting canonicalCommitClient");
  assert.equal(errors.length, 1, "throwing nativePost surfaces host error to writer supervisor");
});
