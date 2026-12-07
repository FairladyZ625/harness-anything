import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext } from "node:test";
import {
  fleetHostWriterOptions,
  fleetLedgerRevision,
  fleetNodeOwners,
  waitForFleetPublication,
} from "./fleet-store.fixture.ts";
import { openDaemonHost, type DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { listenFleetTls, type FleetTlsCenter } from "../src/daemon-host/fleet/center.ts";
import { runFleetTaskCommandClient } from "../src/daemon-host/fleet/peer.ts";
import { randomUUID } from "node:crypto";
import {
  registerBootstrappedDaemonRepo as registerDaemonRepo,
  registerSettledBootstrappedDaemonRepo,
} from "./repo-settings.fixture.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const replicaQuota = 64 * 1024 * 1024;

// Same fixture discipline as fleet-transport.integration: every OS resource is
// owned by the fixture and reclaimed through t.after, because a `node --test`
// timeout suspends the body and never runs try/finally teardown.
export async function fleetNodeClaimFixture(
  t: TestContext,
  wrapRun?: (run: DaemonHost["run"]) => DaemonHost["run"],
  verifyHuman?: Parameters<typeof listenFleetTls>[0]["verifyHuman"],
  now?: () => string,
  loginAuthority?: Parameters<typeof listenFleetTls>[0]["loginAuthority"],
  seedCenterSettings = false,
  runtimeOptions: Pick<
    Parameters<typeof openDaemonHost>[0],
    "runtimeDiscover" | "runtimeLaunch" | "sshTunnels" | "edgeJoins"
  > = {},
  seedRepository?: (rootDir: string) => Promise<void>,
  revokeDeviceSessions?: Parameters<typeof listenFleetTls>[0]["revokeDeviceSessions"],
  replicaOptions: { readonly replicaAdmission?: boolean } = {},
) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-fleet-lease-"))),
    repo = path.join(root, "repo"),
    userRoot = path.join(root, "user"),
    stateRoot = path.join(root, "state"),
    keyFile = path.join(root, "tls.key"),
    certFile = path.join(root, "tls.crt");
  mkdirSync(path.join(repo, "harness"), { recursive: true });
  const git = (...args: readonly string[]): string =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Lease Test");
  git("config", "user.email", "lease@example.invalid");
  git("commit", "--allow-empty", "-qm", "base");
  writeFileSync(
    path.join(repo, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: lease\nsettings: {}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  git("add", "harness");
  git("commit", "-qm", "harness");
  const registration = { canonicalRoot: repo, repoId: "lease-repo", userRoot, createConvenienceLinks: false } as const;
  if (seedCenterSettings) await registerSettledBootstrappedDaemonRepo(registration);
  else registerDaemonRepo(registration);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  await seedRepository?.(repo);
  const key = readFileSync(keyFile),
    cert = readFileSync(certFile);
  const owners = await fleetNodeOwners({
    userRoot,
    owners: { "node-one": "person-one", "node-two": "person-one", "center-node": "person-center" },
    repoIds: ["lease-repo"],
    localPersonId: "lease-owner",
  });
  const closers: Array<() => unknown> = [],
    hosts: DaemonHost[] = [],
    centers: FleetTlsCenter[] = [];
  const openCenter = async (
    host: DaemonHost,
    port?: number,
    extra: Pick<Parameters<typeof listenFleetTls>[0], "edgeJoin" | "createMemberEdgeJoin"> = {},
  ): Promise<FleetTlsCenter> => {
    const center = await listenFleetTls({
      host,
      stateRoot,
      ...fleetHostWriterOptions(userRoot, ["lease-repo"]),
      key,
      cert,
      ...(port === undefined ? {} : { port }),
      replicaDiskQuotaBytes: replicaQuota,
      authenticate: (nodeId, credential) => credential === `secret-${nodeId}`,
      nodeOwner: owners.nodeOwner,
      verifyHuman: verifyHuman ?? owners.verifyHuman,
      authenticateExecutionPrincipal: owners.authenticateExecutionPrincipal,
      ...(replicaOptions.replicaAdmission
        ? {
            verifyReplica: (auth: import("../src/daemon-host/transport/auth-context.ts").DaemonAuthenticationContext) =>
              createIdentitySession(userRoot, { fetch: owners.keycloak.fetch }).bindReplica!(auth),
          }
        : {}),
      ...(loginAuthority ? { loginAuthority } : {}),
      ...(revokeDeviceSessions ? { revokeDeviceSessions } : {}),
      ...extra,
    });
    centers.push(center);
    return center;
  };
  const openHost = async (): Promise<DaemonHost> => {
    const host = await openDaemonHost({
      ...runtimeOptions,
      daemonId: "lease-center",
      userRoot,
      ...(now ? { now } : {}),
    });
    const wrapped = wrapRun ? { ...host, run: wrapRun(host.run) } : host;
    hosts.push(wrapped);
    await host.attachmentsSettled();
    return wrapped;
  };
  const closeHost = async (host: DaemonHost): Promise<void> => {
    const at = hosts.indexOf(host);
    if (at >= 0) hosts.splice(at, 1);
    await host.close();
  };
  const closeFixtures = async () => {
    const trackedResults = await Promise.allSettled(
        closers
          .splice(0)
          .reverse()
          .map((close) => Promise.resolve().then(close)),
      ),
      centerResults = await Promise.allSettled(centers.splice(0).map((target) => target.close())),
      hostResults = await Promise.allSettled(hosts.splice(0).map((target) => target.close())),
      results = [...trackedResults, ...centerResults, ...hostResults];
    await owners.close();
    // A Windows tree can still hold a file open for a moment after the hosts close, and
    // a throwing hook skips every later fixture's after hook (node:test stops the queue),
    // stranding that fixture's host and its replica-sync retry timer. Retry, then report the
    // leftover instead of aborting cleanup; the OS temp cleaner removes what remains.
    try {
      removeTempRepository(root);
    } catch (error) {
      console.warn(`[fleet-lease-fixture] could not remove ${root}: ${String(error)}`);
    }
    const unexpected = results
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map(({ reason }) => reason)
      .filter((reason) => !isExpectedStaleWriterClose(reason));
    if (unexpected.length > 0) throw new AggregateError(unexpected, "fleet lease fixture cleanup failed");
  };
  t.after(closeFixtures);
  const host = await openHost(),
    center = await openCenter(host);
  const command = async (
    nodeId: string,
    action: Record<string, unknown>,
    waitMs = 5_000,
    taskId: string | null = typeof action.taskId === "string" ? action.taskId : null,
    accessToken?: string,
  ) => {
    const { planAppendix, ...protocolAction } = action;
    const result = await runFleetTaskCommandClient({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId,
      credential: `secret-${nodeId}`,
      readAccessToken: async () => accessToken ?? (await owners.readAccessToken(nodeId)()),
      opId: randomUUID(),
      repoId: "lease-repo",
      taskId,
      action: protocolAction as never,
      waitMs,
      ...(accessToken ? { accessToken } : {}),
    });
    if (action.kind === "task-create" && result.outcome === "applied") {
      await waitForFleetPublication(host, "lease-repo", String(result.receipt?.opId), localAuthFixture());
      const planPath = await realizeTaskPlanFixture(
        repo,
        String((result.receipt as Record<string, unknown>).packagePath),
        (planPath) => host.run("lease-repo", { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
        typeof action.title === "string" ? action.title : undefined,
      );
      if (typeof planAppendix === "string" && planAppendix.trim() !== "") {
        const authoredPath = path.join(repo, "harness", planPath.replace(/^harness\//u, "")),
          detail = planAppendix.trim(),
          authoredPlan = readFileSync(authoredPath, "utf8").replace(/^(## [^\r\n]+\r?\n\r?\n)/gmu, `$1${detail}\n\n`);
        writeFileSync(authoredPath, authoredPlan);
        const planReceipt = await host.run(
          "lease-repo",
          { kind: "doc-submit", paths: [planPath.replace(/^harness\//u, "")] },
          localAuthFixture(),
        );
        if (planReceipt.outcome !== "applied")
          throw new Error(`task plan fixture update failed: ${JSON.stringify(planReceipt)}`);
        await waitForFleetPublication(host, "lease-repo", String(planReceipt.opId), localAuthFixture());
      }
    }
    return result;
  };
  const commandOn = (target: FleetTlsCenter, nodeId: string, action: Record<string, unknown>, waitMs = 5_000) =>
    runFleetTaskCommandClient({
      port: target.port,
      ca: cert,
      servername: "localhost",
      nodeId,
      credential: `secret-${nodeId}`,
      readAccessToken: owners.readAccessToken(nodeId),
      opId: randomUUID(),
      repoId: "lease-repo",
      taskId: typeof action.taskId === "string" ? action.taskId : null,
      action: action as never,
      waitMs,
    });
  const eventCount = (): number => fleetLedgerRevision(repo, "lease-repo");
  return {
    root,
    userRoot,
    repo,
    stateRoot,
    writerEpochStateRoot: path.join(userRoot, "fleet"),
    host,
    center,
    owners,
    peer: (nodeId: string) => ({
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId,
      credential: `secret-${nodeId}`,
      readAccessToken: owners.readAccessToken(nodeId),
      repoId: "lease-repo",
    }),
    command,
    commandOn,
    openHost,
    openCenter,
    closeHost,
    eventCount,
    track: (close: () => unknown) => {
      closers.push(close);
    },
    close: closeFixtures,
  };
}

function isExpectedStaleWriterClose(reason: unknown): boolean {
  const code =
    reason instanceof Error && "code" in reason ? (reason as Error & { readonly code?: unknown }).code : null;
  if (
    code === "client_disconnected" ||
    code === "ABORT_ERR" ||
    (reason instanceof Error && reason.name === "AbortError")
  )
    return true;
  return (
    reason instanceof Error &&
    "code" in reason &&
    (reason as Error & { readonly code?: unknown }).code === "writer_epoch_stale"
  );
}

export function localAuthFixture() {
  return {
    transportKind: "unix-socket" as const,
    unixSocketOwnerBoundary: {
      ownerUid: process.getuid?.() ?? 0,
      source: "unix-socket-filesystem-owner-boundary" as const,
    },
  };
}
