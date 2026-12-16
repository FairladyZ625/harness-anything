// harness-test-tier: integration
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import {
  fleetHostWriterOptions,
  fleetLedgerRevision,
  fleetNodeOwners,
  writeCachedLocalhostTlsCert,
} from "./fleet-store.fixture.ts";
import { openSqliteEventStore } from "@harness-anything/storage";

import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { listenFleetTls, type FleetTlsCenter } from "../src/daemon-host/fleet/center.ts";
import { openRepoCell } from "../src/daemon-host/repo-cell-open.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import * as fleetTransportReplicaSyncCases from "./fleet-transport-replica-sync.cases.ts";

type FleetTestSubject = {
  nodeId: string;
  repoId: string;
  taskId: string;
  executionId: string;
  paths: readonly string[];
  viewId: string;
};

const replicaQuota = 64 * 1024 * 1024;
function reclaimer() {
  const closers: Array<() => void> = [],
    centers: FleetTlsCenter[] = [];
  return {
    track: (close: () => void) => {
      closers.push(close);
    },
    hold: async (opening: Promise<FleetTlsCenter>) => {
      const center = await opening;
      centers.push(center);
      return center;
    },
    reclaim: async () => {
      for (const close of closers.splice(0)) close();
      for (const center of centers.splice(0)) await center.close();
    },
  };
}

describe("fleet-transport-scale", { concurrency: 2 }, () => {
  test("production Fleet TLS entry sustains 3/10/32 Git-less edge processes across eight repos without duplicate writes", async (t) => {
    const fixture = await scaleFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center();
    for (const count of [3, 10, 32]) {
      const clients = fixture.clients.splice(0, count),
        before = fixture.commitCounts(),
        acceptedBefore = fixture.ledgerRevisions(),
        children = await startChildrenAtWriteBarrier(fixture, center.port, clients);
      for (const child of children) child.release();
      let results: ChildResult[];
      try {
        results = await Promise.all(children.map((child) => child.result));
      } finally {
        await fixture.settleFollowers(clients.map((client) => client.subject.repoId));
      }
      assert.equal(results.length, count);
      assert.equal(
        results.every(
          (result) =>
            result.ok &&
            result.gitAbsent &&
            Number.isSafeInteger(result.replica.knownHead?.sequence) &&
            result.replica.knownHead.revision >= result.center.revision,
        ),
        true,
        JSON.stringify(results),
      );
      await Promise.all(
        results.map((result, index) =>
          waitForVisibleWorktree(
            fixture.host,
            result.repoId,
            result.center.opId,
            fixture.owners.auth(clients[index]!.subject),
          ),
        ),
      );
      const repoCuts = fixture
          .commitCounts()
          .map((row, index) => ({ repoId: row.repoId, commits: row.commits - before[index]!.commits })),
        materializedCommits = repoCuts.reduce((sum, row) => sum + row.commits, 0),
        touchedRepos = new Set(results.map((result) => result.repoId)).size,
        childWindows = results.map((result, index) => ({
          label: clients[index]!.label,
          repoId: result.repoId,
          startedAt: result.startedAt,
          endedAt: result.endedAt,
        })),
        evidence = `Fleet follower publication evidence: ${JSON.stringify({ count, materializedCommits, touchedRepos, repoCuts, childWindows })}`;
      t.diagnostic(evidence);
      assert.ok(materializedCommits >= touchedRepos && materializedCommits <= count, evidence);
      const accepted = fixture.eventsAfter(acceptedBefore);
      assert.equal(accepted.length, count, "each edge write accepts exactly one SQLite event");
      assert.equal(new Set(accepted.map((event) => event.opId)).size, count);
      assert.deepEqual(accepted.map((event) => event.opId).sort(), results.map((result) => result.center.opId).sort());
      const intervalsOverlap = results.some((left, index) =>
        results
          .slice(index + 1)
          .some(
            (right) =>
              left.repoId !== right.repoId &&
              Math.max(left.startedAt, right.startedAt) < Math.min(left.endedAt, right.endedAt),
          ),
      );
      assert.equal(intervalsOverlap, true, "at least two repo transport/write windows must overlap");
      const readMs: number[] = [];
      for (const client of clients) {
        const started = performance.now(),
          shown = await fixture.host.run(
            client.subject.repoId,
            { kind: "doc-show", path: client.path },
            fixture.owners.auth(client.subject),
          );
        readMs.push(performance.now() - started);
        assert.equal(shown.evidence, client.body);
      }
      readMs.sort((a, b) => a - b);
      assertPerformanceBudget(readMs[Math.ceil(readMs.length * 0.95) - 1]!, 2_000, "Fleet read p95 exceeded 2s");
    }
  });

  function git(rootDir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }

  function localAuthFixture() {
    return {
      transportKind: "unix-socket" as const,
      unixSocketOwnerBoundary: {
        ownerUid: process.getuid?.() ?? 0,
        source: "unix-socket-filesystem-owner-boundary" as const,
      },
    };
  }

  type ScaleClient = {
    subject: FleetTestSubject;
    path: string;
    body: string;
    label: string;
  };
  type ChildResult = {
    ok: boolean;
    gitAbsent: boolean;
    repoId: string;
    startedAt: number;
    endedAt: number;
    center: { opId: string };
    replica: { outcome: string };
  };
  type ChildRun = { ready: Promise<void>; release: () => void; result: Promise<ChildResult> };
  async function startChildrenAtWriteBarrier(
    fixture: Awaited<ReturnType<typeof scaleFixture>>,
    port: number,
    clients: readonly ScaleClient[],
  ): Promise<ChildRun[]> {
    const children: ChildRun[] = [];
    // Readiness is setup, not the scale assertion: launch cold pulls in small waves so a loaded
    // runner cannot starve one wave. Every ready child remains alive, and all 32
    // write/replica windows are still released together below.
    for (let offset = 0; offset < clients.length; offset += 8) {
      const wave = clients.slice(offset, offset + 8).map((client) => runChild(fixture, port, client));
      children.push(...wave);
      await Promise.all(wave.map((child) => child.ready));
    }
    return children;
  }
  async function scaleFixture(t: TestContext) {
    const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-scale-")),
      userRoot = path.join(root, "user"),
      stateRoot = path.join(root, "state"),
      keyFile = path.join(root, "tls.key"),
      certFile = path.join(root, "tls.crt"),
      emptyPath = path.join(root, "empty-path"),
      owned = reclaimer();
    mkdirSync(emptyPath);
    const repos = Array.from({ length: 8 }, (_, index) => ({
      repoId: `fleet-r${index}`,
      rootDir: path.join(root, `repo-${index}`),
    }));
    for (const repo of repos) {
      cloneGoldenGitRepo(repo.rootDir, { variant: "basic" });
      mkdirSync(path.join(repo.rootDir, "harness"), { recursive: true });
      writeFileSync(
        path.join(repo.rootDir, "harness/harness.yaml"),
        `schema: harness-anything/v1\nname: ${repo.repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
      );

      git(repo.rootDir, "add", "harness");
      git(repo.rootDir, "commit", "-qm", "harness");
      registerDaemonRepo({ canonicalRoot: repo.rootDir, repoId: repo.repoId, userRoot, createConvenienceLinks: false });
    }
    const { key, cert } = writeCachedLocalhostTlsCert(keyFile, certFile);
    const owners = await fleetNodeOwners({
        userRoot,
        owners: Object.fromEntries(Array.from({ length: 45 }, (_, index) => [`node-${index}`, "fleet-owner"])),
        repoIds: repos.map((repo) => repo.repoId),
      }),
      host = await openDaemonHost({ daemonId: "fleet-scale", userRoot, openCell: openRepoCell }),
      clients: ScaleClient[] = [];
    t.after(async () => {
      try {
        await owned.reclaim();
      } finally {
        try {
          await host.close();
        } finally {
          await owners.close();
          removeTempRepository(root);
        }
      }
    });
    signInAt(userRoot, "fleet-owner");
    await host.attachmentsSettled();
    const drafts = Array.from({ length: 45 }, (_, index) => {
        const repo = repos[index % repos.length]!,
          taskId = `task-f${index}`,
          subject: FleetTestSubject = {
            nodeId: `node-${index}`,
            repoId: repo.repoId,
            taskId,
            executionId: `execution-${index}`,
            paths: [`tasks/${taskId}-${taskId}/notes.md`],
            viewId: `node-${index}`,
          };
        return { index, repo, taskId, subject };
      }),
      repoIds = repos.map((repo) => repo.repoId);
    let created: Array<(typeof drafts)[number] & { packagePath: string }>;
    try {
      created = await Promise.all(
        drafts.map(async (draft) => {
          const auth = owners.auth(draft.subject),
            receipt = await host.run(
              draft.repo.repoId,
              { kind: "task-create", taskId: draft.taskId, title: draft.taskId },
              auth,
            );
          assert.equal(
            receipt.outcome,
            "applied",
            `task-create rejected: ${JSON.stringify({
              receipt,
              draftIndex: draft.index,
              taskId: draft.taskId,
              nodeId: draft.subject.nodeId,
              repoId: draft.subject.repoId,
            })}`,
          );
          return { ...draft, packagePath: String((receipt as Record<string, unknown>).packagePath) };
        }),
      );
    } finally {
      await settleFollowers(host, repoIds);
    }
    let prepared: Array<{ subject: FleetTestSubject; opId: string; client: ScaleClient }>;
    try {
      prepared = await Promise.all(
        created.map(async ({ subject, index, packagePath, repo, taskId }) => {
          await realizeTaskPlanFixture(
            repo.rootDir,
            packagePath,
            (planPath) => host.run(repo.repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
            taskId,
          );
          const auth = owners.auth(subject),
            started = await host.run(
              repo.repoId,
              { kind: "task-start", taskId, executionId: subject.executionId },
              auth,
            );
          assert.equal(
            started.outcome,
            "applied",
            `task-start rejected: ${JSON.stringify({
              receipt: started,
              draftIndex: index,
              taskId,
              nodeId: subject.nodeId,
              repoId: subject.repoId,
            })}`,
          );
          return {
            subject,
            opId: started.opId,
            client: {
              subject,
              path: subject.paths[0]!,
              body: `# ${taskId}\n\nbody-${index}\n`,
              label: `client-${index}`,
            },
          };
        }),
      );
    } finally {
      await settleFollowers(host, repoIds);
    }
    for (const value of prepared) {
      clients.push(value.client);
    }
    await Promise.all(
      prepared.map((value) =>
        waitForVisibleWorktree(host, value.subject.repoId, value.opId, owners.auth(value.subject)),
      ),
    );
    return {
      root,
      host,
      certFile,
      emptyPath,
      clients,
      owners,
      track: owned.track,
      center: () =>
        owned.hold(
          listenFleetTls({
            host,
            stateRoot,
            ...fleetHostWriterOptions(userRoot, repoIds),
            key,
            cert,
            replicaDiskQuotaBytes: replicaQuota,
            authenticate: (nodeId, credential) => credential === `secret-${nodeId}`,
            nodeOwner: owners.nodeOwner,
            verifyHuman: owners.verifyHuman,
          }),
        ),
      ledgerRevisions: () =>
        new Map(repos.map((repo) => [repo.repoId, fleetLedgerRevision(repo.rootDir, repo.repoId)])),
      eventsAfter: (cuts: ReadonlyMap<string, number>) =>
        repos.flatMap((repo) => {
          const reader = openSqliteEventStore({ rootInput: repo.rootDir, repoId: repo.repoId, readOnly: true });
          try {
            return reader.events().filter((event) => event.workspaceRevision > cuts.get(repo.repoId)!);
          } finally {
            reader.close();
          }
        }),
      commitCounts: () =>
        repos.map((repo) => ({
          repoId: repo.repoId,
          commits: Number(git(repo.rootDir, "rev-list", "--count", "HEAD")),
        })),
      settleFollowers: (repoIds: readonly string[]) => settleFollowers(host, repoIds),
      close: async () => {
        await owned.reclaim();
        await host.close();
        removeTempRepository(root);
      },
    };
  }

  function settleFollowers(host: Awaited<ReturnType<typeof openDaemonHost>>, repoIds: readonly string[]) {
    return Promise.all(
      [...new Set(repoIds)].map((repoId) =>
        host.settleMaterialization(repoId, "verify event-derived Git follower after scale writes"),
      ),
    );
  }
  // Edge children report their result on stdout, so both runners settle on `close`, not `exit`:
  // `exit` fires when the process ends and can precede the last stdout chunk, which under a
  // 32-way fan-out leaves the parent parsing a truncated line.
  function runChild(fixture: Awaited<ReturnType<typeof scaleFixture>>, port: number, client: ScaleClient): ChildRun {
    const directory = path.join(fixture.root, "children", client.label);
    mkdirSync(directory, { recursive: true });
    const bodyFile = path.join(directory, "body"),
      configFile = path.join(directory, "config.json");
    writeFileSync(bodyFile, client.body);
    writeFileSync(
      configFile,
      JSON.stringify({
        port,
        caFile: fixture.certFile,
        servername: "localhost",
        nodeId: client.subject.nodeId,
        credential: `secret-${client.subject.nodeId}`,
        repoId: client.subject.repoId,
        executionId: client.subject.executionId,
        viewRoot: path.join(directory, "view"),
        path: client.path,
        bodyFile,
        retry: true,
        // Keep the aggregate retry budget near four minutes while allowing one loaded-runner
        // transport turn the same 30-second window used by the other Fleet integration fixtures.
        timeoutMs: 30_000,
        maxAttempts: 24,
        label: client.label,
        writeBarrier: true,
      }),
    );
    let resolveReady!: () => void,
      rejectReady!: (error: unknown) => void,
      release = (): void => {};
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      }),
      result = new Promise<ChildResult>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.join(import.meta.dirname, "fixtures/fleet-edge-child.mjs"), configFile],
          { env: { ...process.env, PATH: fixture.emptyPath }, stdio: ["pipe", "pipe", "pipe"] },
        );
        fixture.track(() => child.kill("SIGKILL"));
        release = () => child.stdin.end("write\n");
        let buffered = "",
          resultLine = "",
          errors = "",
          readySeen = false;
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
          buffered += chunk;
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            const frame = JSON.parse(line) as { event?: string };
            if (frame.event === "write-ready") {
              readySeen = true;
              resolveReady();
            } else resultLine = line;
          }
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
          errors += chunk;
        });
        child.on("error", (error) => {
          if (!readySeen) rejectReady(error);
          reject(error);
        });
        child.on("close", (code) => {
          if (code !== 0) {
            const error = new Error(`edge ${client.label} exited ${code}: ${errors}`);
            if (!readySeen) rejectReady(error);
            reject(error);
          } else
            try {
              resolve(JSON.parse(resultLine || buffered.trim()));
            } catch (error) {
              reject(error);
            }
        });
      });
    return { ready, release: () => release(), result };
  }

  async function waitForVisibleWorktree(
    host: Awaited<ReturnType<typeof openDaemonHost>>,
    repoId: string,
    opId: string,
    binding: Parameters<Awaited<ReturnType<typeof openDaemonHost>>["run"]>[2],
  ): Promise<void> {
    const rootDir = host.status().repos.find((repo) => repo.repoId === repoId)?.rootDir;
    if (rootDir === undefined) throw new Error(`repository ${repoId} is not loaded`);
    const receipt = await host.run(
      repoId,
      { kind: "receipt-show", opId, waitFor: ["worktree_visible"], timeoutMs: 30_000 },
      binding,
    );
    assert.equal(receipt.worktree?.state, "verified", JSON.stringify(receipt));
  }

  // Consolidated from fleet-transport-replica-sync.integration.test.ts
  test(
    "resident replica sync and runtime request correlation share one center",
    { timeout: 180_000 },
    fleetTransportReplicaSyncCases.case_1,
  );
  test(
    "a replica stopped during token resolution never enters the session handshake",
    fleetTransportReplicaSyncCases.case_2,
  );
  test(
    "a replica stopped while awaiting session.ready releases its connection",
    { timeout: 10_000 },
    fleetTransportReplicaSyncCases.case_3,
  );
});
