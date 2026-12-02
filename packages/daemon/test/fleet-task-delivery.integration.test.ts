// harness-test-tier: integration
import assert from "node:assert/strict";
import { resolveHarnessLayout, sha256Text, upsertCloseoutSubmissionFacts } from "@harness-anything/kernel";
import { createIncrementalGitBundle } from "@harness-anything/storage";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { DaemonTaskRuntimeContextResult } from "../src/daemon-host/protocol/daemon-protocol-runtime-context.ts";
import { prepareEdgeTaskDelivery } from "../src/daemon-host/fleet-task-delivery.ts";
import { readPublishedTaskCut } from "../src/daemon-host/runtime-worker-push.ts";
import { readEdgeRuntimeRepository } from "../src/daemon-host/fleet-edge-runtime-read.ts";
import {
  readFleetRepositoryMetadataClient,
  runFleetEdgeFileUploadClient,
} from "../src/daemon-host/fleet-edge-write.ts";
import { runFleetTaskCommandClient } from "../src/daemon-host/fleet/peer.ts";
import { dualSyncFixture, ledgerRevision } from "./fleet-dual-sync.fixture.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";

const gitConfigNull = process.platform === "win32" ? "NUL" : "/dev/null";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { renderCliReceipt } from "@harness-anything/cli/internal/cli/receipt-render-registry";

test("edge Fleet document rejection is normalized for CLI rendering", { timeout: 60_000 }, async (t) => {
  const fixture = await dualSyncFixture();
  t.after(() => fixture.close());
  const created = await fixture.createTask("node-one", "task-edge-doc-rejection", "Edge document rejection");
  fixture.writeWorktree("node-one", `${created.packagePath}/closeout.md`, "# Edge change\n");
  const rejected = await fixture.edgeTask("node-one", { kind: "doc-submit", taskId: created.taskId });
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.taskId, created.taskId, JSON.stringify(rejected));
  assert.equal(typeof rejected.rejectionExplanation, "string", JSON.stringify(rejected));
  const detail = rejected.detail as { readonly unresolvedTouches?: readonly { readonly path?: string }[] };
  assert.ok(
    detail.unresolvedTouches?.some((touch) => touch.path?.endsWith("/closeout.md")),
    JSON.stringify(rejected),
  );
  const rendered = renderCliReceipt(rejected);
  assert.equal(rendered.stream, "stderr");
  assert.match(rendered.text, /canonical lease-checked task command/u);
  assert.match(rendered.text, /closeout\.md/u);
  assert.match(rendered.text, /ha task start task-edge-doc-rejection/u);
  assert.doesNotMatch(rendered.text, /No remediation was recorded/u);
});

for (const explicit of [false, true])
  test(
    `separate clones: real CLI ${explicit ? "explicit" : "default"} task submit publishes its exact cut`,
    { timeout: 90_000 },
    async (t) => {
      const cleanup = new AsyncDisposableStack();
      t.after(() => cleanup.disposeAsync());
      const fixture = await dualSyncFixture();
      cleanup.defer(() => fixture.close());
      const config = fixture.channel("node-one"),
        edgeRoot = config.workspaceRoot,
        remote = path.join(fixture.root, "origin.git"),
        edgeUser = path.join(fixture.root, "edge-user");
      const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull };
      for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
        delete gitEnv[name];
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe", env: gitEnv }).trim();
      git(fixture.root, "clone", "--bare", "--no-local", fixture.repo, remote);
      fixture.git("remote", "add", "origin", remote);
      fixture.git("fetch", "origin");
      // The clone exists independently of the center's object store and shares only origin.
      git(fixture.root, "clone", "--no-local", remote, edgeRoot);
      git(edgeRoot, "config", "user.name", "person-node-one");
      git(edgeRoot, "config", "user.email", "person-node-one@users.noreply.github.com");
      const created = await fixture.createTask("node-one", "task-seeded", "CLI repository delivery");
      const started = await fixture.edgeTask("node-one", {
        kind: "task-start",
        taskId: created.taskId,
        executionId: "exe-seeded",
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      await fixture.waitPublished(String(started.opId));
      const snapshot = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
        .snapshot as { workspace: { path: string } };
      const cwd = path.join(edgeRoot, snapshot.workspace.path);
      mkdirSync(path.dirname(cwd), { recursive: true });
      git(edgeRoot, "worktree", "add", "-b", created.taskId, cwd, "origin/main");
      // Create the edge delivery commit under the identity bound to this task dispatch.
      git(cwd, "config", "user.name", "person-node-one");
      git(cwd, "config", "user.email", "person-node-one@users.noreply.github.com");
      writeFileSync(path.join(cwd, "delivery.ts"), "export const delivered = true;\n");
      git(cwd, "add", "delivery.ts");
      git(cwd, "commit", "-qm", "feat: deliver repository change");
      const commitSha = git(cwd, "rev-parse", "HEAD");
      if (explicit) {
        const centerWorktree = path.join(fixture.repo, snapshot.workspace.path);
        mkdirSync(path.dirname(centerWorktree), { recursive: true });
        fixture.git("worktree", "add", "--detach", centerWorktree, "origin/main");
      }
      assert.throws(() => fixture.git("cat-file", "-e", commitSha));
      const closeout = `${created.packagePath}/closeout.md`,
        body =
          "## Summary\nRepository delivery.\n## Verification\nReal isolated CLI tested.\n## Residual Risk\nReal provider unverified.\n## Same Mechanism Elsewhere\nSubmission precedes runtime exit.\n";
      fixture.writeWorktree("node-one", closeout, body);
      const reportPath = `${created.packagePath}/artifacts/report.md`,
        reportBody = "# Edge report\n";
      fixture.writeWorktree("node-one", reportPath, reportBody);
      registerDaemonRepo({
        canonicalRoot: edgeRoot,
        repoId: "dual-repo",
        mode: "remote-edge",
        userRoot: edgeUser,
        createConvenienceLinks: false,
      });
      writeFleetEdgeConfig(edgeUser, "dual-repo", config);
      fixture.owners.signIn(edgeUser, "node-one", edgeRoot);
      // The delivery daemon claims node-one's replication slot when it attaches; the fixture's own
      // resident stream must stop first, or the two keep fencing each other for the slot and every
      // replica-dependent wait below races a stream that is repeatedly reset mid-batch.
      await fixture.stopResidentSync("node-one");
      const oidc = createIdentitySession(edgeUser, { fetch: fixture.owners.keycloak.fetch });
      const edge = await openDaemonHost({
        daemonId: "delivery-edge",
        userRoot: edgeUser,
        oidc,
      });
      // node:test after hooks run FIFO. Drain the edge while its center and identity
      // authority are still available, or an in-flight review failure retries for 90s.
      cleanup.defer(() => edge.close());
      await edge.attachmentsSettled();
      const transport = createUnixSocketTransportServer({
        daemonId: "delivery-edge",
        socketPath: localUserDaemonEndpoint(edgeUser, "delivery-edge"),
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({
            host: edge,
            build: { commit: null },
            authContext,
            emit,
            sessionPrincipal: async () => (await oidc.bind({ transportKind: "unix-socket" })).oidcPrincipal,
          }),
      });
      await transport.start();
      cleanup.defer(() => transport.stop());
      const invoke = async (args: string[]) => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_")));
        const child = spawn(
          process.execPath,
          [
            path.resolve("packages/cli/src/index.ts"),
            "--root",
            edgeRoot,
            "--json",
            "task",
            "submit",
            created.taskId,
            ...args,
          ],
          {
            env: { ...env, HARNESS_DAEMON_USER_ROOT: edgeUser, HARNESS_DAEMON_ID: "delivery-edge" },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "",
          stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        return { code, stdout, stderr };
      };
      const before = ledgerRevision(fixture);
      const originalCloseout = readFileSync(path.join(fixture.repo, "harness", closeout), "utf8");
      const wrong = await invoke(["--commit", "f".repeat(40)]);
      assert.equal(wrong.code, 1, JSON.stringify(wrong));
      assert.equal(ledgerRevision(fixture), before);
      if (explicit) {
        // dec_E369B8616F50A6208B293997E7 CH2: a Summary-only body with prose is a valid closeout,
        // so the rejected fixture carries headings without any prose — it derives no claim.
        fixture.writeWorktree("node-one", closeout, "# Closeout\n\n## Summary\n\n## Verification\n");
        const incomplete = await invoke(["--commit", commitSha]);
        assert.equal(incomplete.code, 1, JSON.stringify(incomplete));
        assert.equal(
          git(remote, "rev-parse", `refs/heads/${created.taskId}`),
          commitSha,
          "failed submission leaves diagnostic code published",
        );
        assert.equal(ledgerRevision(fixture), before, "documents and submission reject atomically");
        assert.equal(readFileSync(path.join(fixture.repo, "harness", closeout), "utf8"), originalCloseout);
        fixture.writeWorktree("node-one", closeout, body);
        for (const action of [
          { kind: "task-submit", taskId: created.taskId, commitSha: fixture.git("rev-parse", "HEAD") },
          { kind: "task-submit", taskId: created.taskId, executionId: "exe-other", commitSha },
          { kind: "task-submit", taskId: "task-other", commitSha },
        ]) {
          const denied = await runFleetTaskCommandClient({
            readAccessToken: async () => `device-token-${config.nodeId}`,
            hostname: config.host,
            port: config.port,
            ca: readFileSync(config.caPath),
            servername: config.servername,
            nodeId: config.nodeId,
            credential: config.credential,
            repoId: config.repoId,
            taskId: action.taskId,
            action,
            opId: `negative-${action.taskId}-${action.executionId ?? "sha"}`,
            waitMs: 1000,
            timeoutMs: 5000,
          }).catch((error: unknown) => {
            assert.ok(error instanceof Error && "code" in error, String(error));
            return { outcome: "op_rejected", code: error.code };
          });
          assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
          assert.ok(
            ["delivery_fetch_failed", "lease_holder_mismatch", "entity_not_found", "task_read_failed"].includes(
              String(denied.code),
            ),
            JSON.stringify(denied),
          );
          assert.equal(ledgerRevision(fixture), before);
        }
      }
      const submitted = await invoke(explicit ? ["--commit", commitSha] : []);
      assert.equal(submitted.code, 0, JSON.stringify(submitted));
      await catchUpReplica({
        host: config.host,
        port: config.port,
        ca: readFileSync(config.caPath),
        servername: config.servername,
        nodeId: config.nodeId,
        credential: config.credential,
        repoId: config.repoId,
        viewRoot: config.viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
        readAccessToken: fixture.owners.readAccessToken(config.nodeId),
      });
      const accepted = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
        .snapshot as unknown as DaemonTaskRuntimeContextResult["snapshot"];
      assert.equal(accepted.executions[0].submission.commitSha, commitSha);
      assert.deepEqual(accepted.executions[0].submission.deliverables, ["delivery.ts"]);
      assert.equal(
        accepted.executions[0].submission.artifacts?.find((artifact) => artifact.path === reportPath)?.blobSha256,
        sha256Text(reportBody),
      );
      assert.equal(accepted.lease, null, "submission atomically releases the lease");
      assert.equal(git(remote, "rev-parse", `refs/heads/${created.taskId}`), commitSha);
      assert.equal(
        readFileSync(fixture.worktree("node-one", closeout), "utf8"),
        upsertCloseoutSubmissionFacts(body, accepted.executions[0].submission),
      );
      const duplicate = await invoke(explicit ? ["--commit", commitSha] : []);
      assert.equal(duplicate.code, 0, JSON.stringify(duplicate));
      fixture.owners.keycloak.revoke("person-node-one", "dual-repo", ["task-submit"]);
      const stale = await invoke([]);
      assert.equal(stale.code, 1, JSON.stringify(stale));
      assert.match(stale.stdout, /authorization_denied|access_denied/u);
      assert.equal(git(remote, "rev-parse", `refs/heads/${created.taskId}`), commitSha);
    },
  );

test(
  "edge task submit tolerates a stale lease replica and the center accepts its current lease",
  { timeout: 90_000 },
  async (t) => {
    const fixture = await dualSyncFixture();
    t.after(() => fixture.close());
    const config = fixture.channel("node-one"),
      edgeRoot = config.workspaceRoot,
      remote = path.join(fixture.root, "stale-edge-remote.git"),
      git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(fixture.root, "clone", "--bare", "--no-local", fixture.repo, remote);
    fixture.git("remote", "add", "origin", remote);
    fixture.git("fetch", "origin");
    git(fixture.root, "clone", "--no-local", remote, edgeRoot);
    const created = await fixture.createTask("node-one", "task-stale-edge-view", "Stale edge lease view");
    const started = await fixture.edgeTask("node-one", {
      kind: "task-start",
      taskId: created.taskId,
      executionId: "exe-stale-edge-view",
    });
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await fixture.waitPublished(String(started.opId));
    const current = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
        .snapshot as unknown as DaemonTaskRuntimeContextResult["snapshot"],
      workspace = current.workspace;
    assert.equal(workspace?.kind, "worktree");
    assert.equal(current.lease?.executionId, "exe-stale-edge-view");
    const cwd = path.join(edgeRoot, workspace!.path);
    mkdirSync(path.dirname(cwd), { recursive: true });
    git(edgeRoot, "worktree", "add", "-b", created.taskId, cwd, "origin/main");
    git(cwd, "config", "user.name", "person-node-one");
    git(cwd, "config", "user.email", "person-node-one@users.noreply.github.com");
    writeFileSync(path.join(cwd, "delivery.ts"), "export const delivered = true;\n");
    git(cwd, "add", "delivery.ts");
    git(cwd, "commit", "-qm", "feat: deliver from an edge with a stale replica");
    const commitSha = git(cwd, "rev-parse", "HEAD"),
      closeout = `${created.packagePath}/closeout.md`;
    fixture.writeWorktree(
      "node-one",
      closeout,
      "## Summary\nEdge delivery.\n## Verification\nStale replica preflight.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nTask delivery uses the center lease.\n",
    );
    const docSubmit = await fixture.edgeTask("node-one", { kind: "doc-submit", taskId: created.taskId });
    assert.equal(docSubmit.outcome, "applied", JSON.stringify(docSubmit));
    const stale = { ...current, lease: null };
    assert.equal(
      stale.executions.find((execution) => execution.iteration === current.task?.iteration)?.state,
      "active",
    );
    const peer = {
      hostname: config.host,
      port: config.port,
      ca: readFileSync(config.caPath, "utf8"),
      servername: config.servername,
      nodeId: config.nodeId,
      credential: config.credential,
      readAccessToken: config.readAccessToken,
      repoId: config.repoId,
    };
    const remoteRef = (): string | null => {
      try {
        return git(remote, "rev-parse", `refs/heads/${created.taskId}`);
      } catch {
        return null;
      }
    };
    const assertRouteHolderRejected = async (executionId: string) =>
      assert.rejects(
        fixture.edgeTask("node-one", {
          kind: "task-submit",
          taskId: created.taskId,
          executionId,
        }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
      );
    await assertRouteHolderRejected("exe-forged-production-route");
    assert.equal(remoteRef(), null, "the production edge task route rejects a forged execution before creating a ref");

    const preflight = async (
      requestPeer: typeof peer,
      action: { readonly kind: "task-submit"; readonly taskId: string; readonly executionId?: string },
      workspaceRoot = edgeRoot,
    ) =>
      prepareEdgeTaskDelivery({
        workspaceRoot,
        action,
        authorize: async () => {
          const metadata = await readFleetRepositoryMetadataClient({
            ...requestPeer,
            actionKind: "task-submit",
            taskId: created.taskId,
          });
          assert.equal(metadata.actionAllowed, true, JSON.stringify(metadata));
          return metadata.personId;
        },
        verifyHolder: async () => {
          await readFleetRepositoryMetadataClient({
            ...requestPeer,
            actionKind: "task-submit",
            taskId: created.taskId,
            executionId: action.executionId ?? null,
          });
        },
        readTask: async () => stale,
      });
    assert.equal(remoteRef(), null, "negative preflight starts with no published task ref");
    await assert.rejects(
      preflight(peer, { kind: "task-submit", taskId: created.taskId, executionId: "exe-forged-before-push" }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
    );
    assert.equal(remoteRef(), null, "wrong execution is rejected before creating a task ref");
    const otherNode = fixture.channel("node-two");
    fixture.owners.reassign("node-two", "person-node-one");
    assert.equal(fixture.owners.nodeOwner("node-two"), "person-node-one");
    const oldNodePeer = {
      ...otherNode,
      ca: readFileSync(otherNode.caPath, "utf8"),
      readAccessToken: otherNode.readAccessToken,
    };
    const oldNodeRoot = path.join(fixture.root, "old-node-workspace");
    git(fixture.root, "clone", "--no-local", remote, oldNodeRoot);
    git(oldNodeRoot, "config", "user.name", "person-node-one");
    git(oldNodeRoot, "config", "user.email", "person-node-one@users.noreply.github.com");
    const oldNodeWorktree = path.join(oldNodeRoot, workspace!.path);
    mkdirSync(path.dirname(oldNodeWorktree), { recursive: true });
    git(oldNodeRoot, "worktree", "add", "-b", created.taskId, oldNodeWorktree, "origin/main");
    git(oldNodeWorktree, "config", "user.name", "person-node-one");
    git(oldNodeWorktree, "config", "user.email", "person-node-one@users.noreply.github.com");
    writeFileSync(path.join(oldNodeWorktree, "delivery.ts"), "export const delivered = true;\n");
    git(oldNodeWorktree, "add", "delivery.ts");
    git(oldNodeWorktree, "commit", "-qm", "feat: stale owner candidate");
    await assert.rejects(
      preflight(oldNodePeer, { kind: "task-submit", taskId: created.taskId }, oldNodeRoot),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
    );
    assert.equal(remoteRef(), null, "same-owner old node is rejected before creating a task ref");
    git(cwd, "push", "origin", `HEAD:refs/heads/${created.taskId}`);
    assert.equal(remoteRef(), commitSha, "negative case also covers an expected ref already equal to remote");
    git(oldNodeRoot, "fetch", "origin");
    assert.equal(await readPublishedTaskCut(oldNodeRoot, created.taskId), commitSha);
    await assert.rejects(
      preflight(oldNodePeer, { kind: "task-submit", taskId: created.taskId }, oldNodeRoot),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
    );
    assert.equal(remoteRef(), commitSha, "same-owner old node cannot update its expected remote ref");
    await assertRouteHolderRejected("exe-forged-production-route-after-ref");
    assert.equal(remoteRef(), commitSha, "the production edge route cannot update an already-matching remote ref");
    await assert.rejects(
      preflight(peer, { kind: "task-submit", taskId: created.taskId, executionId: "exe-forged-after-ref" }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
    );
    assert.equal(remoteRef(), commitSha, "wrong execution cannot update an existing expected ref");
    const prepared = await prepareEdgeTaskDelivery({
      workspaceRoot: edgeRoot,
      action: { kind: "task-submit", taskId: created.taskId },
      authorize: async () => {
        const metadata = await readFleetRepositoryMetadataClient({
          ...peer,
          actionKind: "task-submit",
          taskId: created.taskId,
        });
        assert.equal(metadata.actionAllowed, true, JSON.stringify(metadata));
        return metadata.personId;
      },
      verifyHolder: async () => {
        await readFleetRepositoryMetadataClient({
          ...peer,
          actionKind: "task-submit",
          taskId: created.taskId,
          executionId: null,
        });
      },
      readTask: async () => stale,
    });
    assert.equal(prepared.executionId, undefined);
    assert.equal(prepared.commitSha, commitSha);
    await assert.rejects(
      runFleetTaskCommandClient({
        ...peer,
        nodeId: otherNode.nodeId,
        credential: otherNode.credential,
        readAccessToken: otherNode.readAccessToken,
        opId: randomUUID(),
        taskId: created.taskId,
        action: prepared,
        waitMs: 1000,
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
    );
    await assert.rejects(
      runFleetTaskCommandClient({
        ...peer,
        opId: randomUUID(),
        taskId: created.taskId,
        action: { ...prepared, executionId: "exe-stale-or-forged" },
        waitMs: 1000,
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "lease_holder_mismatch",
    );
    const submitted = await runFleetTaskCommandClient({
      ...peer,
      opId: randomUUID(),
      taskId: created.taskId,
      action: prepared,
      waitMs: 1000,
    });
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await fixture.edgeDocSync("node-one");
    const accepted = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
      .snapshot as unknown as DaemonTaskRuntimeContextResult["snapshot"];
    assert.equal(accepted.executions[0]?.submission?.commitSha, commitSha);
    assert.equal(accepted.lease, null);
    assert.equal(git(remote, "rev-parse", `refs/heads/${created.taskId}`), commitSha);
  },
);

test("edge close cancels an in-flight center retry while the center is offline", { timeout: 20_000 }, async (t) => {
  const fixture = await dualSyncFixture();
  t.after(() => fixture.close());
  const config = fixture.channel("node-one"),
    edgeRoot = config.workspaceRoot,
    edgeUser = path.join(fixture.root, "offline-close-edge-user");
  mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
  writeFileSync(
    path.join(edgeRoot, "harness", "harness.yaml"),
    readFileSync(path.join(fixture.repo, "harness", "harness.yaml")),
  );
  execFileSync("git", ["-C", edgeRoot, "init", "-q"]);
  execFileSync("git", ["-C", edgeRoot, "add", "harness"]);
  execFileSync("git", [
    "-C",
    edgeRoot,
    "-c",
    "user.name=Offline Close",
    "-c",
    "user.email=offline-close@example.invalid",
    "commit",
    "-qm",
    "edge config",
  ]);
  // The fixture's resident stream owns node-one until this edge daemon attaches.
  await fixture.stopResidentSync("node-one");
  registerDaemonRepo({
    canonicalRoot: edgeRoot,
    repoId: "dual-repo",
    mode: "remote-edge",
    userRoot: edgeUser,
    createConvenienceLinks: false,
  });
  writeFleetEdgeConfig(edgeUser, "dual-repo", config);
  fixture.owners.signIn(edgeUser, "node-one", edgeRoot);
  const edge = await openDaemonHost({
    daemonId: "offline-close-edge",
    userRoot: edgeUser,
    oidc: createIdentitySession(edgeUser, { fetch: fixture.owners.keycloak.fetch }),
  });
  let edgeClosed = false;
  t.after(async () => {
    if (!edgeClosed) await edge.close();
  });
  await edge.attachmentsSettled();
  await fixture.center.close();
  const inFlight = edge.run(
    "dual-repo",
    { kind: "task-create", taskId: "task-offline-close", title: "Offline close" },
    {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: process.getuid?.() ?? 0,
        source: "unix-socket-filesystem-owner-boundary",
      },
    },
  );
  const closing = edge.close();
  edgeClosed = true;
  // The node:test timeout is the hang guard: a retry that outlives close fails here instead of
  // measuring a wall-clock duration. The close event is the assertion.
  await closing;
  const receipt = await inFlight;
  assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
  assert.match(String(receipt.rejectionExplanation), /daemon closed|abort/iu);
});

function gitExecIn(cwd: string, ...args: string[]): string {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull };
  for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
    delete env[name];
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe", env }).trim();
}

test(
  "offline center bare origin: edge ha task submit and complete succeed via Fleet TLS incremental bundle without delivery_fetch_failed",
  { timeout: 120_000 },
  async (t) => {
    const cleanup = new AsyncDisposableStack();
    t.after(() => cleanup.disposeAsync());
    const fixture = await dualSyncFixture();
    cleanup.defer(() => fixture.close());

    const config = fixture.channel("node-one"),
      edgeRoot = config.workspaceRoot,
      edgeUser = path.join(fixture.root, "edge-user"),
      emptyCenterBare = path.join(fixture.root, "empty-center-origin.git"),
      edgeRemoteBare = path.join(fixture.root, "edge-remote.git");

    const created = await fixture.createTask("node-one", "task-offline-bundle", "Offline center Fleet bundle delivery");
    const started = await fixture.edgeTask("node-one", {
      kind: "task-start",
      taskId: created.taskId,
      executionId: "exe-offline-bundle",
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    await fixture.waitPublished(String(started.opId));

    // Center origin points to an isolated empty bare repo (completely offline, no task branch, no GitHub remote).
    // Center still holds the stale pre-outage tracking ref for refs/remotes/origin/main, while origin itself is empty.
    gitExecIn(fixture.root, "init", "--bare", "-b", "main", emptyCenterBare);
    fixture.git("remote", "add", "origin", emptyCenterBare);
    const centerBaseMainSha = fixture.git("rev-parse", "main");
    fixture.git("update-ref", "refs/remotes/origin/main", centerBaseMainSha);
    const assertCenterMainUntouchedByDelivery = (deliverySha: string) => {
      assert.equal(fixture.git("rev-parse", "refs/remotes/origin/main"), centerBaseMainSha);
      const centerMainSha = fixture.git("rev-parse", "refs/heads/main");
      assert.notEqual(centerMainSha, deliverySha, "center main branch must remain untouched");
      assert.throws(() => fixture.git("merge-base", "--is-ancestor", deliverySha, "refs/heads/main"));
      assert.throws(() => fixture.git("cat-file", "-e", "refs/heads/main:bundle-delivery.ts"));
      const mainChanges = fixture.git("diff", "--name-only", centerBaseMainSha, "refs/heads/main");
      assert.ok(
        mainChanges
          .split(/\r?\n/u)
          .filter(Boolean)
          .every((changedPath) => changedPath.startsWith("harness/")),
        `center main changed outside harness ledger: ${mainChanges}`,
      );
    };

    // Edge initializes git against an isolated clone after task creation baseline so edge worktree starts from the frozen deliveryBaseline.
    gitExecIn(fixture.root, "clone", "--bare", "--no-local", fixture.repo, edgeRemoteBare);
    gitExecIn(edgeRoot, "init", "-b", "main");
    gitExecIn(edgeRoot, "remote", "add", "origin", edgeRemoteBare);
    gitExecIn(edgeRoot, "fetch", "--quiet", "origin");
    gitExecIn(edgeRoot, "checkout", "-f", "-B", "main", "origin/main");
    gitExecIn(edgeRoot, "config", "user.name", "person-node-one");
    gitExecIn(edgeRoot, "config", "user.email", "person-node-one@users.noreply.github.com");

    const snapshot = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
      .snapshot as { workspace: { path: string } };
    const cwd = path.join(edgeRoot, snapshot.workspace.path);
    mkdirSync(path.dirname(cwd), { recursive: true });
    gitExecIn(edgeRoot, "worktree", "add", "-b", created.taskId, cwd, "origin/main");
    gitExecIn(cwd, "config", "user.name", "person-node-one");
    gitExecIn(cwd, "config", "user.email", "person-node-one@users.noreply.github.com");
    writeFileSync(path.join(cwd, "bundle-delivery.ts"), "export const deliveredViaBundle = true;\n");
    gitExecIn(cwd, "add", "bundle-delivery.ts");
    gitExecIn(cwd, "commit", "-qm", "feat: deliver over fleet bundle");
    const commitSha = gitExecIn(cwd, "rev-parse", "HEAD");
    gitExecIn(cwd, "push", "origin", created.taskId);

    // Center does not have commitSha and its empty bare origin cannot supply it.
    assert.throws(() => fixture.git("cat-file", "-e", `${commitSha}^{commit}`));

    const closeoutPath = `${created.packagePath}/closeout.md`;
    fixture.writeWorktree(
      "node-one",
      closeoutPath,
      "## Summary\nOffline bundle submit.\n## Verification\nIntegration tested.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nChecked submit and complete.\n",
    );

    registerDaemonRepo({
      canonicalRoot: edgeRoot,
      repoId: "dual-repo",
      mode: "remote-edge",
      userRoot: edgeUser,
      createConvenienceLinks: false,
    });
    writeFleetEdgeConfig(edgeUser, "dual-repo", config);
    fixture.owners.signIn(edgeUser, "node-one", edgeRoot);
    await fixture.stopResidentSync("node-one");
    const oidc = createIdentitySession(edgeUser, { fetch: fixture.owners.keycloak.fetch });
    const edge = await openDaemonHost({
      daemonId: "offline-bundle-edge",
      userRoot: edgeUser,
      oidc,
    });
    cleanup.defer(() => edge.close());
    await edge.attachmentsSettled();

    const transport = createUnixSocketTransportServer({
      daemonId: "offline-bundle-edge",
      socketPath: localUserDaemonEndpoint(edgeUser, "offline-bundle-edge"),
      createProtocolServer: (authContext, emit) =>
        createJsonRpcProtocolServer({
          host: edge,
          build: { commit: null },
          authContext,
          emit,
          sessionPrincipal: async () => (await oidc.bind({ transportKind: "unix-socket" })).oidcPrincipal,
        }),
    });
    await transport.start();
    cleanup.defer(() => transport.stop());

    const invokeCli = async (args: string[]) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_")));
      const child = spawn(
        process.execPath,
        [path.resolve("packages/cli/src/index.ts"), "--root", edgeRoot, "--json", ...args],
        {
          env: { ...env, HARNESS_DAEMON_USER_ROOT: edgeUser, HARNESS_DAEMON_ID: "offline-bundle-edge" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      return { code, stdout, stderr };
    };

    // 1. Legacy/no-bundle direct command still fails closed with delivery_fetch_failed when center origin is empty.
    const legacyDenied = await runFleetTaskCommandClient({
      readAccessToken: config.readAccessToken,
      hostname: config.host,
      port: config.port,
      ca: readFileSync(config.caPath),
      servername: config.servername,
      nodeId: config.nodeId,
      credential: config.credential,
      repoId: config.repoId,
      taskId: created.taskId,
      action: { kind: "task-submit", taskId: created.taskId, commitSha },
      opId: `legacy-no-bundle-${randomUUID()}`,
      waitMs: 1000,
      timeoutMs: 5000,
    }).catch((error: unknown) => {
      assert.ok(error instanceof Error && "code" in error, String(error));
      return { outcome: "op_rejected", code: String((error as { code?: unknown }).code) };
    });
    assert.equal(legacyDenied.outcome, "op_rejected");
    assert.equal(legacyDenied.code, "delivery_fetch_failed");

    // 2. Real CLI `ha task submit` succeeds over Fleet TLS incremental bundle despite center's empty bare origin!
    const submitted = await invokeCli(["task", "submit", created.taskId]);
    assert.equal(submitted.code, 0, JSON.stringify(submitted));

    assert.equal(fixture.git("rev-parse", commitSha), commitSha);
    assert.equal(fixture.git("rev-parse", `refs/harness/delivery/submit/${created.taskId}`), commitSha);
    assertCenterMainUntouchedByDelivery(commitSha);
    assert.equal(gitExecIn(emptyCenterBare, "for-each-ref", "--format=%(refname)"), "");

    await catchUpReplica({
      host: config.host,
      port: config.port,
      ca: readFileSync(config.caPath),
      servername: config.servername,
      nodeId: config.nodeId,
      credential: config.credential,
      repoId: config.repoId,
      viewRoot: config.viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      readAccessToken: config.readAccessToken,
    });
    const accepted = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
      .snapshot as unknown as DaemonTaskRuntimeContextResult["snapshot"];
    assert.equal(accepted.executions[0]?.submission?.commitSha, commitSha);
    assert.deepEqual(accepted.executions[0]?.submission?.deliverables, ["bundle-delivery.ts"]);
    assert.deepEqual(accepted.executions[0]?.submission?.changedFiles, ["bundle-delivery.ts"]);
    assert.equal(accepted.task?.status, "in_review");

    // 3. Review + Consent + Merge on edge remote -> `ha task complete` fails closed on forged merge, succeeds on real main merge bundle!
    const reviewStem = "offline-bundle-review";
    mkdirSync(path.join(fixture.repo, "harness", created.packagePath, "artifacts", "reports"), { recursive: true });
    writeFileSync(
      path.join(fixture.repo, "harness", created.packagePath, "artifacts", "reports", `${reviewStem}.md`),
      `# Review ${reviewStem}\n\nApproved offline bundle delivery.\n`,
    );
    writeFileSync(
      path.join(fixture.repo, "harness", `${reviewStem}.json`),
      JSON.stringify({
        verdict: "approved",
        reason: "Approved offline bundle delivery.",
        evidenceChecked: ["closeout.md"],
        findings: [],
      }),
    );
    const reviewAuth = {
      transportKind: "unix-socket" as const,
      unixSocketOwnerBoundary: {
        ownerUid: process.getuid?.() ?? 501,
        source: "unix-socket-filesystem-owner-boundary" as const,
      },
      sessionEnvironment: { HARNESS_ACTOR: "agent:fleet-reviewer" },
    };
    const reviewRes = (await fixture.host.run(
      "dual-repo",
      {
        kind: "task-review-execution",
        taskId: created.taskId,
        executionId: "exe-offline-bundle",
        reviewId: `review-${reviewStem}`,
        fromFile: `harness/${reviewStem}.json`,
      } as never,
      reviewAuth as never,
    )) as Record<string, unknown>;
    assert.equal(reviewRes.outcome, "applied", JSON.stringify(reviewRes));

    const consented = await fixture.centerRun({
      kind: "task-review-consent",
      taskId: created.taskId,
      executionId: "exe-offline-bundle",
      reviewId: `review-${reviewStem}`,
    });
    assert.equal(consented.outcome, "applied", JSON.stringify(consented));

    // Create a real 2-parent merge commit on edge main (not yet present on center).
    gitExecIn(edgeRoot, "checkout", "main");
    gitExecIn(edgeRoot, "fetch", "origin", `refs/heads/${created.taskId}:refs/remotes/origin/${created.taskId}`);
    execFileSync(
      "git",
      ["-C", edgeRoot, "merge", "--no-ff", "-m", "Merge task offline bundle", `origin/${created.taskId}`],
      {
        env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull },
        stdio: "pipe",
      },
    );
    const mergeSha = gitExecIn(edgeRoot, "rev-parse", "HEAD");
    gitExecIn(edgeRoot, "push", "origin", "main");
    assert.throws(() => fixture.git("cat-file", "-e", `${mergeSha}^{commit}`));

    // Negative control: annotating the unmerged branch commit and trying to complete must fail closed with delivery_missing.
    const annotatedForged = await fixture.centerRun({
      kind: "task-annotate",
      taskId: created.taskId,
      executionId: "exe-offline-bundle",
      note: `merge_commit_sha:${commitSha}`,
    });
    assert.equal(annotatedForged.outcome, "applied", JSON.stringify(annotatedForged));
    const forgedComplete = await invokeCli(["task", "complete", created.taskId]);
    assert.equal(forgedComplete.code, 1, JSON.stringify(forgedComplete));
    assert.match(forgedComplete.stdout, /delivery_missing/u);

    // Annotate real merge commit SHA; edge `ha task complete` uploads merge bundle and completes!
    const annotatedMerge = await fixture.centerRun({
      kind: "task-annotate",
      taskId: created.taskId,
      executionId: "exe-offline-bundle",
      note: `merge_commit_sha:${mergeSha}`,
    });
    assert.equal(annotatedMerge.outcome, "applied", JSON.stringify(annotatedMerge));

    const completed = await invokeCli(["task", "complete", created.taskId]);
    assert.equal(completed.code, 0, JSON.stringify(completed));

    assert.equal(fixture.git("rev-parse", `refs/harness/delivery/merge/${mergeSha}`), mergeSha);
    assertCenterMainUntouchedByDelivery(mergeSha);
    const afterComplete = await fixture.centerRun({ kind: "task-show", taskId: created.taskId });
    assert.equal(JSON.parse(String(afterComplete.evidence)).task.status, "done");
  },
);

test(
  "tampered, mismatched-SHA, or bad-baseline delivery bundles are rejected fail-closed with zero claim residue",
  { timeout: 90_000 },
  async (t) => {
    const cleanup = new AsyncDisposableStack();
    t.after(() => cleanup.disposeAsync());
    const fixture = await dualSyncFixture();
    cleanup.defer(() => fixture.close());

    const config = fixture.channel("node-one"),
      edgeRoot = config.workspaceRoot,
      emptyCenterBare = path.join(fixture.root, "neg-empty-origin.git");
    gitExecIn(fixture.root, "init", "--bare", "-b", "main", emptyCenterBare);
    fixture.git("remote", "add", "origin", emptyCenterBare);
    gitExecIn(fixture.root, "clone", "--no-local", fixture.repo, edgeRoot);
    gitExecIn(edgeRoot, "config", "user.name", "person-node-one");
    gitExecIn(edgeRoot, "config", "user.email", "person-node-one@users.noreply.github.com");

    const created = await fixture.createTask("node-one", "task-bundle-negative", "Negative bundle controls");
    const started = await fixture.edgeTask("node-one", {
      kind: "task-start",
      taskId: created.taskId,
      executionId: "exe-bundle-negative",
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    await fixture.waitPublished(String(started.opId));

    const snapshot = readEdgeRuntimeRepository(config, "repo.tasks.runtimeContext.read", { taskId: created.taskId })
      .snapshot as { workspace: { path: string } };
    const cwd = path.join(edgeRoot, snapshot.workspace.path);
    mkdirSync(path.dirname(cwd), { recursive: true });
    gitExecIn(edgeRoot, "worktree", "add", "-b", created.taskId, cwd, "main");
    gitExecIn(cwd, "config", "user.name", "person-node-one");
    gitExecIn(cwd, "config", "user.email", "person-node-one@users.noreply.github.com");
    const baseSha = gitExecIn(cwd, "rev-parse", "HEAD");
    writeFileSync(path.join(cwd, "neg.ts"), "export const neg = 1;\n");
    gitExecIn(cwd, "add", "neg.ts");
    gitExecIn(cwd, "commit", "-qm", "feat: commit one");
    const firstSha = gitExecIn(cwd, "rev-parse", "HEAD");
    writeFileSync(path.join(cwd, "neg.ts"), "export const neg = 2;\n");
    gitExecIn(cwd, "add", "neg.ts");
    gitExecIn(cwd, "commit", "-qm", "feat: commit two");
    const secondSha = gitExecIn(cwd, "rev-parse", "HEAD");

    const validBundle = path.join(fixture.root, "valid.bundle");
    await createIncrementalGitBundle({
      repoRoot: cwd,
      headCommit: firstSha,
      outputPath: validBundle,
      maxBytes: 1024 * 1024,
      excludeCommits: [baseSha],
    });
    const tamperedBundle = path.join(fixture.root, "tampered.bundle");
    const rawBytes = readFileSync(validBundle);
    writeFileSync(tamperedBundle, rawBytes.subarray(0, Math.max(16, Math.floor(rawBytes.byteLength / 2))));

    const claimsDir = path.join(resolveHarnessLayout(fixture.repo).localRoot, "doc-sync-claims");
    const beforeClaims = existsSync(claimsDir) ? readdirSync(claimsDir) : [];
    const beforeRev = ledgerRevision(fixture);

    const peer = {
      readAccessToken: config.readAccessToken,
      hostname: config.host,
      port: config.port,
      ca: readFileSync(config.caPath),
      servername: config.servername,
      nodeId: config.nodeId,
      credential: config.credential,
      repoId: config.repoId,
    };

    // 1. Tampered/truncated bundle is rejected and staged claim file is cleaned up.
    const tamperedDesc = await runFleetEdgeFileUploadClient({
      ...peer,
      filePath: tamperedBundle,
      mediaType: "application/vnd.harness.git-bundle",
      timeoutMs: 10_000,
    });
    await assert.rejects(
      runFleetTaskCommandClient({
        ...peer,
        opId: randomUUID(),
        taskId: created.taskId,
        action: { kind: "task-submit", taskId: created.taskId, commitSha: firstSha },
        deliveryBundle: tamperedDesc,
        waitMs: 1000,
        timeoutMs: 10_000,
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "delivery_fetch_failed",
    );
    assert.deepEqual(existsSync(claimsDir) ? readdirSync(claimsDir) : [], beforeClaims);
    assert.throws(() => fixture.git("rev-parse", `refs/harness/delivery/submit/${created.taskId}`));
    assert.equal(ledgerRevision(fixture), beforeRev);

    // 2. SHA mismatch (bundle carries firstSha, action requests secondSha) is rejected and cleaned up.
    const validDesc = await runFleetEdgeFileUploadClient({
      ...peer,
      filePath: validBundle,
      mediaType: "application/vnd.harness.git-bundle",
      timeoutMs: 10_000,
    });
    await assert.rejects(
      runFleetTaskCommandClient({
        ...peer,
        opId: randomUUID(),
        taskId: created.taskId,
        action: { kind: "task-submit", taskId: created.taskId, commitSha: secondSha },
        deliveryBundle: validDesc,
        waitMs: 1000,
        timeoutMs: 10_000,
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "delivery_fetch_failed",
    );
    assert.deepEqual(existsSync(claimsDir) ? readdirSync(claimsDir) : [], beforeClaims);
    assert.throws(() => fixture.git("cat-file", "-e", `${secondSha}^{commit}`));
    assert.equal(ledgerRevision(fixture), beforeRev);

    // 3. Oversize file rejected before upload.
    await assert.rejects(
      runFleetEdgeFileUploadClient({
        ...peer,
        filePath: validBundle,
        mediaType: "application/vnd.harness.git-bundle",
        maxBytes: 16,
        timeoutMs: 10_000,
      }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "delivery_bundle_too_large",
    );
  },
);
