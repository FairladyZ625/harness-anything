// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { promisify } from "node:util";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { managedRbacSessionStore } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import { policyActionDeclarations } from "@harness-anything/kernel";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  createAuthorizationProvider,
  createIdentitySession,
  daemonOidcCenterSelections,
} from "../src/daemon-host/authorization-provider.ts";
import { daemonServiceUnit, daemonServiceUnitContent } from "../src/daemon-host/client/daemon-service.ts";
import { localDefaultBinding } from "../src/daemon-host/daemon-host-binding.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { readDispatchStreamHeader } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { resolveRepoBootstrap } from "../src/daemon-host/repo-bootstrap.ts";
import { evaluateIdentityPerson } from "../src/daemon-host/repo-cell-authorization.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { fetchWithTlsCa } from "../src/daemon-host/tls-ca-certificate.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { policyTestCenter, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { initRepo } from "./task-surface.fixtures.ts";

// --- Original host: daemon-host-keycloak-resume.test.ts ---
describe("daemon-host-keycloak-resume", () => {
  test("daemon close waits for managed RBAC resume before stopping its services", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-host-rbac-close-")),
      events: string[] = [];
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
        releaseResume = resolve;
      }),
      host = await openDaemonHost({
        daemonId: "rbac-close",
        userRoot: path.join(parent, "user"),
        managedRbac: {
          run: async () => ({ ok: true }),
          resume: async () => {
            events.push("resume-start");
            await resumeGate;
            events.push("resume-end");
          },
          stop: async () => {
            events.push("stop");
            return { ok: true };
          },
        },
      });
    try {
      const closing = host.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(
        events,
        ["resume-start"],
        "shutdown must not stop an empty child set before resume launches RBAC",
      );
      releaseResume();
      await closing;
      assert.deepEqual(events, ["resume-start", "resume-end", "stop"]);
    } finally {
      releaseResume();
      removeTempRepository(parent);
    }
  });

  test("daemon startup defers runtime discovery, and a catalog read does not repeat it", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-host-runtime-discovery-lazy-")),
      userRoot = path.join(parent, "user");
    let discoveries = 0;
    const host = await openDaemonHost({
      daemonId: "runtime-discovery-lazy",
      userRoot,
      runtimeDiscover: () => {
        discoveries += 1;
        return [];
      },
    });
    try {
      await host.attachmentsSettled();
      assert.equal(discoveries, 0, "opening a daemon must not scan provider executables");
      const listed = await host.runtimeInstance("daemon.runtimeInstance.list", { all: true }, auth);
      assert.equal(listed.ok, true, JSON.stringify(listed));
      assert.equal(discoveries, 1, "the first catalog read records the machine's installations once");
      // Observed and recorded: every later catalog read is a local read, so the GUI's polling does
      // not execute a provider CLI per request.
      const again = await host.runtimeInstance("daemon.runtimeInstance.list", { all: true }, auth);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(discoveries, 1, "a recorded catalog is not re-witnessed");
      // --probe remains the explicit observation lane.
      await host.runtimeInstance("daemon.runtimeInstance.list", { all: true, probe: true }, auth);
      assert.equal(discoveries, 2, "--probe still refreshes the witness snapshot");
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  // The daemon-side shape of the 2026-10-05 build-superseded handoff: a successor daemon consults
  // the identity center while the managed center's own resume is still running, and the
  // not-yet-started center refuses the connection ("TypeError: fetch failed", then HTTP 503). The
  // consultation must wait for the resume — a center still starting is a slow daemon start, never a
  // broken repo.
  test(
    "a binding consults the identity center only after the managed resume has settled",
    { timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-host-rbac-resume-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        rbacConfig = path.join(userRoot, "rbac", "config.json"),
        // One URL for the whole test, like the managed center across a restart: the same address is
        // refused while the center resumes and answers once the resume settles.
        center = await gatedCenter((await policyTestCenter()).url);
      rosterRepo(rootDir, "rbac-resume");
      registerDaemonRepo({ canonicalRoot: rootDir, repoId: "rbac-resume", userRoot, createConvenienceLinks: false });
      signInPolicyTestUser(userRoot, "writer", ["rbac-resume"], "admin");
      writeFileSync(rbacConfig, JSON.stringify({ url: center.url, realm: "harness" }));
      let releaseResume!: () => void;
      const resumeGate = new Promise<void>((resolve) => {
          releaseResume = resolve;
        }),
        records: Record<string, unknown>[] = [],
        host = await openDaemonHost({
          daemonId: "rbac-resume",
          userRoot,
          recordLifecycle: (record) => records.push(record),
          managedRbac: { run: async () => ({ ok: true }), resume: () => resumeGate, stop: async () => ({ ok: true }) },
        });
      try {
        await host.attachmentsSettled();
        // A repository with no runtimes to adopt attaches without consulting the center.
        assert.equal(host.status().repos.find((repo) => repo.repoId === "rbac-resume")?.state, "attached");
        let settled: unknown = null;
        const pending = host.run("rbac-resume", { kind: "task-list" }, auth).then((receipt) => {
          settled = receipt;
          return receipt;
        });
        for (let turn = 0; turn < 20 && settled === null; turn += 1)
          await new Promise((resolve) => setImmediate(resolve));
        assert.equal(
          settled,
          null,
          "the binding must park behind the identity center's resume, not fail its first fetch",
        );
        center.release();
        releaseResume();
        const receipt = await pending;
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        assert.equal(
          records.some((record) => record.event === "identity_ready"),
          true,
          "the settled resume is the lifecycle fact the CLI wait port reads",
        );
      } finally {
        releaseResume();
        center.release();
        await host.close();
        await center.close();
        removeTempRepository(parent);
      }
    },
  );

  // A failed resume is a startup barrier that never completed. The daemon must refuse the request
  // with that real cause even when the center is reachable: proceeding would authorize writes against
  // a center whose policy sync (for example, an outdated vertical declaration) never ran.
  test("a failed resume refuses repository writes with the resume's real cause", { timeout: 30_000 }, async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-host-rbac-resume-failed-")),
      userRoot = path.join(parent, "user"),
      rootDir = path.join(parent, "repo"),
      center = await gatedCenter((await policyTestCenter()).url),
      records: Record<string, unknown>[] = [],
      resumeFailure = Object.assign(
        new Error(
          "This repository's vertical declaration (harness/vertical.json) still uses a retired construct: completion.closeoutDefaults.codeDoc.",
        ),
        { code: "vertical_declaration_outdated" },
      );
    rosterRepo(rootDir, "rbac-resume-failed");
    registerDaemonRepo({
      canonicalRoot: rootDir,
      repoId: "rbac-resume-failed",
      userRoot,
      createConvenienceLinks: false,
    });
    signInPolicyTestUser(userRoot, "writer", ["rbac-resume-failed"], "admin");
    writeFileSync(path.join(userRoot, "rbac", "config.json"), JSON.stringify({ url: center.url, realm: "harness" }));
    const host = await openDaemonHost({
      daemonId: "rbac-resume-failed",
      userRoot,
      recordLifecycle: (record) => records.push(record),
      managedRbac: {
        run: async () => ({ ok: true }),
        resume: () => Promise.reject(resumeFailure),
        stop: async () => ({ ok: true }),
      },
    });
    try {
      await host.attachmentsSettled();
      // The center answers, so only the failed resume stands between this write and success.
      center.release();
      const receipt = await host.run("rbac-resume-failed", { kind: "task-list" }, auth);
      assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
      assert.equal(receipt.code, "vertical_declaration_outdated", JSON.stringify(receipt));
      assert.match(receipt.rejectionExplanation ?? "", /retired construct/u);
      assert.equal(
        records.some((record) => record.event === "rbac_resume_failed"),
        true,
        "the failed resume must be recorded in the lifecycle log",
      );
    } finally {
      center.release();
      await host.close();
      await center.close();
      removeTempRepository(parent);
    }
  });

  test(
    "a rejected startup resume is retried on demand and concurrent callers share the recovery",
    { timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-host-rbac-resume-recovery-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        center = await gatedCenter((await policyTestCenter()).url),
        failure = Object.assign(new Error("managed Keycloak port is still occupied"), { code: "rbac_port_in_use" });
      let portOccupied = true,
        attempts = 0,
        releaseRecovery!: () => void,
        releaseRecoveryStarted!: () => void,
        releaseResumeFailure!: () => void;
      const recoveryGate = new Promise<void>((resolve) => {
          releaseRecovery = resolve;
        }),
        recoveryStarted = new Promise<void>((resolve) => {
          releaseRecoveryStarted = resolve;
        }),
        resumeFailure = new Promise<void>((resolve) => {
          releaseResumeFailure = resolve;
        }),
        records: Record<string, unknown>[] = [];
      rosterRepo(rootDir, "rbac-resume-recovery");
      registerDaemonRepo({
        canonicalRoot: rootDir,
        repoId: "rbac-resume-recovery",
        userRoot,
        createConvenienceLinks: false,
      });
      signInPolicyTestUser(userRoot, "writer", ["rbac-resume-recovery"], "admin");
      writeFileSync(path.join(userRoot, "rbac", "config.json"), JSON.stringify({ url: center.url, realm: "harness" }));
      const host = await openDaemonHost({
        daemonId: "rbac-resume-recovery",
        userRoot,
        recordLifecycle: (record) => {
          records.push(record);
          if (record.event === "rbac_resume_failed") releaseResumeFailure();
        },
        managedRbac: {
          run: async () => ({ ok: true }),
          resume: () => {
            attempts += 1;
            if (portOccupied) return Promise.reject(failure);
            releaseRecoveryStarted();
            return recoveryGate;
          },
          stop: async () => ({ ok: true }),
        },
      });
      try {
        await host.attachmentsSettled();
        center.release();
        await resumeFailure;
        assert.ok(attempts >= 1, "opening starts a managed resume attempt");
        assert.equal(
          records.some((record) => record.event === "rbac_resume_failed"),
          true,
          "the first start failure must settle before the simulated port is released",
        );
        const failedResumes = records.filter((record) => record.event === "rbac_resume_failed").length,
          attemptsBeforeRecovery = attempts;

        portOccupied = false;
        const recoveries = [
          host.run("rbac-resume-recovery", { kind: "task-list" }, auth),
          host.run("rbac-resume-recovery", { kind: "task-list" }, auth),
        ];
        await recoveryStarted;
        assert.equal(attempts, attemptsBeforeRecovery + 1, "the first request after release starts a new resume");
        releaseRecovery();
        const results = await Promise.all(recoveries);
        assert.equal(attempts, attemptsBeforeRecovery + 1, "concurrent requests share one recovery attempt");
        assert.deepEqual(
          results.map((receipt) => receipt.outcome),
          ["applied", "applied"],
        );
        assert.equal(
          records.filter((record) => record.event === "rbac_resume_failed").length,
          failedResumes,
          "the failed launch remains observable while the successful recovery records readiness",
        );
        assert.equal(
          records.some((record) => record.event === "identity_ready"),
          true,
        );
      } finally {
        portOccupied = false;
        releaseRecovery();
        center.release();
        await host.close();
        await center.close();
        removeTempRepository(parent);
      }
    },
  );

  /** The realm's address behind a gate: connections are refused until the center "finishes resuming". */
  async function gatedCenter(upstreamUrl: string): Promise<{
    readonly url: string;
    readonly release: () => void;
    readonly close: () => Promise<void>;
  }> {
    let ready = false;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      if (!ready) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      const upstream = net.connect(Number(new URL(upstreamUrl).port), "127.0.0.1");
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.on("error", () => socket.destroy());
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    // A fixture that fails before its teardown registers must not hold the test process open.
    server.unref();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      release: () => {
        ready = true;
      },
      close: () => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
});

// --- Consolidated from daemon-service-ca.integration.test.ts ---
describe("daemon-service-ca", () => {
  const exec = promisify(execFile);

  test("service CA environments retain HTTPS verification across fresh Node processes", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-service-ca-"));
    t.after(() => removeTempRepository(root));
    const certFile = path.join(root, "R&D ca 100% $HOME.pem"),
      keyFile = path.join(root, "key.pem");
    // Same temporary certificate recipe as fleet-tls-session.fixture.ts, without opening a daemon/store.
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
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const server = createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (_request, response) => {
      response.end("trusted");
    });
    t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const script = `
      try {
        const response = await fetch(${JSON.stringify(`https://127.0.0.1:${address.port}`)});
        console.log(await response.text());
      } catch (error) {
        console.log(error.cause?.code);
        process.exitCode = error.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT" ? 0 : 1;
      }
    `;
    const target = { userRoot: path.join(root, "user"), daemonId: "ca-test" },
      launch = { ...target, execPath: process.execPath, entry: "/unused/daemon.js", searchPath: "/usr/bin:/bin" };
    for (const platform of ["linux", "darwin"] as const) {
      const unit = daemonServiceUnit(target, platform, root)!;
      for (const extraCaCerts of [undefined, certFile]) {
        const content = daemonServiceUnitContent(unit, { ...launch, extraCaCerts });
        // Decode the generated environment only; this test never loads a host service.
        const env: NodeJS.ProcessEnv =
          platform === "darwin"
            ? JSON.parse(
                execFileSync(
                  "python3",
                  [
                    "-c",
                    "import json,plistlib,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())['EnvironmentVariables']))",
                  ],
                  { input: content, encoding: "utf8" },
                ),
              )
            : Object.fromEntries(
                content
                  .split("\n")
                  .filter((line) => line.startsWith("Environment="))
                  .map((line) => {
                    const assignment: string = JSON.parse(line.slice("Environment=".length));
                    const equals = assignment.indexOf("=");
                    return [assignment.slice(0, equals), assignment.slice(equals + 1).replaceAll("%%", "%")];
                  }),
              );
        assert.deepEqual(Object.keys(env).sort(), extraCaCerts ? ["NODE_EXTRA_CA_CERTS", "PATH"] : ["PATH"]);
        if (extraCaCerts) assert.equal(env.NODE_EXTRA_CA_CERTS, certFile);
        // A successor reads the same persisted environment without inheriting the installer's shell.
        for (let start = 0; start < 2; start++) {
          const result = await exec(process.execPath, ["--input-type=module", "-e", script], { env, cwd: root });
          assert.equal(result.stdout.trim(), extraCaCerts ? "trusted" : "DEPTH_ZERO_SELF_SIGNED_CERT");
        }
      }
    }
  });
});

// --- Consolidated from writer-keycloak-tls.integration.test.ts ---
describe("writer-keycloak-tls", () => {
  function certificate(root: string, name: string) {
    const key = path.join(root, `${name}.key`),
      cert = path.join(root, `${name}.pem`);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-subj",
        `/CN=${name}`,
        "-days",
        "1",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
      ],
      { stdio: "ignore" },
    );
    return { key, cert, pem: readFileSync(cert, "utf8") };
  }

  async function tlsRealm(root: string) {
    const ca = certificate(root, "root"),
      other = certificate(root, "other"),
      key = path.join(root, "leaf.key"),
      csr = path.join(root, "leaf.csr"),
      cert = path.join(root, "leaf.pem"),
      ext = path.join(root, "leaf.ext");
    execFileSync(
      "openssl",
      ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr, "-subj", "/CN=keycloak.test"],
      { stdio: "ignore" },
    );
    writeFileSync(ext, "subjectAltName=DNS:keycloak.test\nbasicConstraints=critical,CA:FALSE\n");
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        csr,
        "-CA",
        ca.cert,
        "-CAkey",
        ca.key,
        "-CAcreateserial",
        "-out",
        cert,
        "-days",
        "1",
        "-extfile",
        ext,
      ],
      { stdio: "ignore" },
    );
    const seen: { path: string; body: string }[] = [];
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
      void (async () => {
        let raw = "";
        for await (const chunk of request) raw += String(chunk);
        seen.push({ path: request.url!, body: raw });
        const form = request.headers["content-type"]?.includes("x-www-form-urlencoded"),
          answer = await keycloak.fetch(`https://keycloak.test${request.url}`, {
            method: request.method,
            headers: request.headers as Record<string, string>,
            ...(raw === "" ? {} : { body: form ? new URLSearchParams(raw) : raw }),
          });
        response.writeHead(answer.status, Object.fromEntries(answer.headers));
        response.end(await answer.text());
      })().catch((error: unknown) => {
        response.writeHead(500);
        response.end(String(error));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const keycloak = fakeKeycloak(`https://127.0.0.1:${address.port}/realms/harness`);
    return {
      url: `https://127.0.0.1:${address.port}`,
      realm: "harness",
      clientId: "harness-center",
      certificate: ca.pem,
      servername: "keycloak.test",
      wrongCa: other.pem,
      keycloak,
      seen,
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      },
    };
  }

  for (const trust of ["trusted", "missing-ca", "wrong-ca", "wrong-host"] as const) {
    test(`real HTTPS writer authorization: ${trust}`, async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-writer-tls-")),
        realm = await tlsRealm(root),
        repoId = workspaceId("writer-tls"),
        repo = path.join(root, "repo"),
        rootDir = canonicalRoot(repo, true),
        provider = new KeycloakPolicyAdapter({ ...realm, resourceServerClientId: realm.clientId }, (input, init) =>
          fetchWithTlsCa(fetch, realm.certificate, input, init, realm.servername),
        ),
        accessToken = realm.keycloak.account("tls-person"),
        selected = {
          url: realm.url,
          realm: realm.realm,
          clientId: realm.clientId,
          ...(trust === "missing-ca" ? {} : { certificate: trust === "wrong-ca" ? realm.wrongCa : realm.certificate }),
          servername: trust === "wrong-host" ? "wrong.test" : realm.servername,
        },
        auth: DaemonAuthenticationContext = {
          transportKind: "unix-socket",
          unixSocketOwnerBoundary: {
            ownerUid: process.getuid?.() ?? 0,
            source: "unix-socket-filesystem-owner-boundary",
          },
          oidcPrincipal: {
            provider,
            personId: "tls-person",
            subject: "tls-person",
            expiresAt: Date.now() + 60_000,
            accessToken,
            authority: selected,
          },
        };
      const opened: { supervisor?: Awaited<ReturnType<typeof openWriterSupervisor>> } = {};
      t.after(async () => {
        await opened.supervisor?.close();
        await realm.close();
        removeTempRepository(root);
      });
      await provider.syncBasePolicy("center-token");
      realm.keycloak.permit(
        "tls-person",
        repoId,
        policyActionDeclarations().map(({ policyAction }) => policyAction),
      );
      mkdirSync(repo);
      initRepo(rootDir);
      const authority = openPersistentWriterEpoch({ stateRoot: path.join(root, "epochs"), holderId: "tls-test" }),
        lease = authority.acquire(repoId),
        fence = {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot: path.join(root, "epochs"),
          repoId,
          epoch: lease.epoch,
          holderId: lease.holderId,
        };
      authority.close();
      const open = openWriterSupervisor({
        repoId,
        rootDir,
        ownerId: "tls-test",
        defaultWriterEpochFence: fence,
        bootstrap: resolveRepoBootstrap({ rootDir, repoId, personId: "tls-person", displayName: "TLS" }, auth),
        authorizationCenter: async () => ({ ...selected, provider, accessToken: "center-token" }),
      });
      if (trust !== "trusted") {
        await assert.rejects(open, (error: Error & { code?: string }) => {
          assert.equal(error.code, "keycloak_tls_certificate_error");
          assert.match(
            error.message,
            trust === "wrong-host"
              ? /ERR_TLS_CERT_ALTNAME_INVALID/u
              : /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN/u,
          );
          assert.match(error.message, /CA.*certificate/iu);
          assert.doesNotMatch(error.message, /authorization endpoint could not be reached/u);
          return true;
        });
        return;
      }
      const supervisor = await open;
      opened.supervisor = supervisor;
      assert.equal((supervisor.bootstrapReceipt() as { outcome: string }).outcome, "applied");
      for (const center of [false, true]) {
        const binding = localDefaultBinding(auth);
        const result = await supervisor.request<{ outcome: string; authorizationDecision: { outcome: string } }>(
          "run",
          {
            action: { kind: "task-create", taskId: `task-tls-${center}`, title: "Trusted worker" },
          },
          {
            ...binding,
            identityAuthorization: {
              ...binding.identityAuthorization,
              ...(center ? { center: async () => ({ ...selected, provider, accessToken: "center-token" }) } : {}),
            },
          },
        );
        assert.equal(result.outcome, "applied", JSON.stringify(result));
        assert.equal(result.authorizationDecision.outcome, "allowed");
      }
      const push = await supervisor.request<{ outcome: string; authorizationDecision: { outcome: string } }>(
        "run",
        {
          action: { kind: "task-push", taskId: "task-tls-false" },
        },
        localDefaultBinding(auth),
      );
      assert.equal(push.authorizationDecision.outcome, "allowed", JSON.stringify(push));
      assert.ok(
        realm.seen.some(({ body }) => new URLSearchParams(body).get("permission")?.endsWith("#task-push")),
        "task push reaches UMA authorization before its missing-worktree domain rejection",
      );
      assert.ok(
        realm.seen.some(({ path: endpoint }) => endpoint.includes("/policy/evaluate")),
        "center credential revived in worker",
      );
    });
  }

  for (const trusted of [true, false]) {
    test(`real HTTPS OIDC authority preserves trust and certificate diagnostics: ${trusted}`, async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-oidc-tls-")),
        realm = await tlsRealm(root),
        userRoot = path.join(root, "user"),
        issuer = `${realm.url}/realms/harness`,
        authority = {
          url: realm.url,
          realm: realm.realm,
          clientId: realm.clientId,
          certificate: trusted ? realm.certificate : realm.wrongCa,
          servername: realm.servername,
        },
        token = realm.keycloak.account("tls-person");
      t.after(async () => {
        await realm.close();
        removeTempRepository(root);
      });
      mkdirSync(path.join(userRoot, "rbac"), { recursive: true });
      writeFileSync(path.join(userRoot, "rbac", "config.json"), JSON.stringify({ mode: "external", ...authority }));
      writeFileSync(path.join(userRoot, "rbac", "center-client-secret"), "secret");
      managedRbacSessionStore(userRoot, issuer, realm.realm).write(
        JSON.stringify({
          schema: "harness-oidc-session/v3",
          issuer,
          authority,
          accessToken: token,
          subject: "tls-person",
          personId: "tls-person",
          expiresAt: Date.now() + 3_600_000,
        }),
      );
      realm.keycloak.permit(
        "tls-person",
        "tls-repo",
        policyActionDeclarations().map(({ policyAction }) => policyAction),
      );
      const service = createIdentitySession(userRoot);
      if (!trusted) {
        await assert.rejects(service.bind({ transportKind: "unix-socket" }), {
          code: "keycloak_tls_certificate_error",
        });
        await assert.rejects(service.center(), { code: "keycloak_tls_certificate_error" });
        // Bypass discovery to prove a failing refresh also surfaces the TLS diagnosis.
        daemonOidcCenterSelections(userRoot).write(undefined, { issuer, authority });
        managedRbacSessionStore(userRoot, issuer, realm.realm).write(
          JSON.stringify({
            schema: "harness-oidc-session/v3",
            issuer,
            authority,
            accessToken: token,
            refreshToken: token,
            subject: "tls-person",
            personId: "tls-person",
            expiresAt: 1,
            sessionExpiresAt: null,
          }),
        );
        await assert.rejects(service.bind({ transportKind: "unix-socket" }), {
          code: "keycloak_tls_certificate_error",
        });
        await assert.rejects(service.requireSession(), { code: "keycloak_tls_certificate_error" });
        return;
      }
      const bound = await service.bind({ transportKind: "unix-socket" }),
        binding = localDefaultBinding(bound),
        answer = globalThis.fetch,
        observed: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        observed.push(String(input instanceof Request ? input.url : input));
        return answer(input, init);
      }) as typeof fetch;
      let result: Awaited<ReturnType<typeof evaluateIdentityPerson>>;
      try {
        result = await evaluateIdentityPerson({
          credential: binding.identityAuthorization!,
          personId: "tls-person",
          action: "task-push",
          resource: { kind: "repository", repoId: "tls-repo" },
        });
      } finally {
        globalThis.fetch = answer;
      }
      assert.equal(result.outcome, "allowed");
      // The evaluation rebinds to the current global fetch, so a post-open interceptor sees the
      // request while the authority CA and SNI still decide whether it succeeds.
      assert.ok(observed.length > 0, "authorization follows a post-open global fetch interceptor");
      assert.equal(bound.oidcPrincipal?.authority.certificate, realm.certificate);
      assert.equal(bound.oidcPrincipal?.authority.servername, realm.servername);
      for (const mode of ["external", "managed"] as const) {
        const defaultProvider = createAuthorizationProvider({
          ...authority,
          mode,
          resourceServerClientId: realm.clientId,
        });
        assert.equal(
          (
            await defaultProvider.authorize({
              userAccessToken: token,
              action: "task-push",
              resource: { kind: "repository", repoId: "tls-repo" },
            })
          ).outcome,
          "allowed",
          "omitted fetchPort stays TLS-aware",
        );
      }
      const center = await service.center();
      assert.equal(center.certificate, realm.certificate);
      assert.equal(
        (
          await center.provider.authorize({
            userAccessToken: token,
            action: "task-push",
            resource: { kind: "repository", repoId: "tls-repo" },
          })
        ).outcome,
        "allowed",
      );
    });
  }
});

// --- Consolidated from writer-session-authorization.integration.test.ts ---
describe("writer-session-authorization", () => {
  const createServer = createHttpServer;

  for (const scenario of ["init", "delayed-write", "ended-session"] as const) {
    test(`production writer resolves the original host session for ${scenario}`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-writer-session-")),
        repoId = workspaceId("writer-session"),
        rootDir = canonicalRoot(root),
        seen: string[] = [],
        server = createServer((request, response) => {
          seen.push(request.headers.authorization ?? "");
          response.writeHead(request.headers.authorization === "Bearer live-token" ? 200 : 401, {
            "content-type": "application/json",
          });
          response.end(JSON.stringify({ result: true }));
        });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address() as import("node:net").AddressInfo,
        authority = openPersistentWriterEpoch({ stateRoot: path.join(root, "epochs"), holderId: "session-test" }),
        lease = authority.acquire(repoId),
        fence = {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot: path.join(root, "epochs"),
          repoId,
          epoch: lease.epoch,
          holderId: lease.holderId,
        };
      authority.close();
      let token = scenario === "init" ? "old-token" : "live-token",
        calls = 0,
        currentPerson: string | null = "person-session",
        release!: () => void,
        requested!: () => void;
      const requestedToken = new Promise<void>((resolve) => {
          requested = resolve;
        }),
        releasedToken = new Promise<void>((resolve) => {
          release = resolve;
        }),
        auth: DaemonAuthenticationContext = {
          transportKind: "unix-socket",
          unixSocketOwnerBoundary: {
            ownerUid: process.getuid?.() ?? 0,
            source: "unix-socket-filesystem-owner-boundary",
          },
          oidcPrincipal: {
            personId: "person-session",
            subject: "subject-session",
            expiresAt: Date.now() + 60_000,
            accessToken: token,
            authority: { url: `http://127.0.0.1:${address.port}`, realm: "harness", clientId: "harness-center" },
          },
          localSessionAccessToken: async () => {
            calls += 1;
            requested();
            await releasedToken;
            return token;
          },
        };
      let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
      try {
        initRepo(rootDir);
        // Init exercises workerData and the first open-time authorization, rather than a helper.
        const bootstrap = resolveRepoBootstrap(
            { rootDir, repoId, personId: "person-session", displayName: "Session" },
            auth,
          ),
          opening = openWriterSupervisor({
            repoId,
            rootDir,
            ownerId: "session-test",
            bootstrap,
            defaultWriterEpochFence: fence,
            identitySession: async () => {
              if (currentPerson === null)
                throw Object.assign(new Error("session ended"), { code: "authentication_required" });
              return { ...auth.oidcPrincipal!.authority, personId: currentPerson, accessToken: token };
            },
          });
        if (scenario === "init") {
          await Promise.race([
            requestedToken,
            opening.then(() => {
              throw new Error("init did not resolve the host session");
            }),
          ]);
          token = "live-token";
          release();
        } else {
          token = "live-token";
          release();
        }
        supervisor = await opening;
        assert.equal((supervisor.bootstrapReceipt() as { outcome: string }).outcome, "applied");
        if (scenario === "init") {
          assert.ok(calls > 0, "init requested a current token from the host");
          assert.ok(seen.length > 0, "init authorizes through UMA");
        } else {
          const initCalls = calls;
          // Reset the synchronization barrier so the token changes after postMessage, at authorization.
          token = "old-token";
          const delayed = new Promise<void>((resolve) => {
            release = resolve;
          });
          const binding = localDefaultBinding({
            ...auth,
            localSessionAccessToken: async () => {
              calls += 1;
              requested();
              await delayed;
              if (scenario === "ended-session")
                throw Object.assign(new Error("original session ended"), { code: "authentication_required" });
              return token;
            },
          });
          const reached = new Promise<void>((resolve) => {
              requested = resolve;
            }),
            result = supervisor.request<{ outcome: string; code?: string }>(
              "run",
              { action: { kind: "task-create", taskId: "task-session", title: "Session" } },
              binding,
            );
          const umaBefore = seen.length;
          // Attach a rejection handler before waiting: DataCloneError is the pre-fix positive control.
          await Promise.race([
            reached,
            result.then(() => {
              throw new Error("write did not resolve the host session");
            }),
          ]);
          token = "live-token";
          release();
          if (scenario === "ended-session") {
            const denied = await result;
            assert.equal(denied.outcome, "op_rejected");
            assert.equal(denied.code, "authentication_required");
            assert.equal(seen.length, umaBefore, "ended sessions never send UMA");
          } else {
            assert.equal((await result).outcome, "applied");
            assert.equal(seen.length, umaBefore + 1, "one UMA call without retry");
          }
          assert.equal(calls, initCalls + 1);
        }
        if (scenario === "delayed-write") {
          // A public runtime ingress cannot borrow the daemon session for an identity-only caller.
          const runtimeBinding = {
            actor: { principal: { personId: "person-session" }, executor: null },
            source: "local" as const,
          };
          const action = {
            kind: "event",
            type: "runtime_dispatch_requested",
            opId: "runtime-session-continued",
            dispatchContext: { role: null, taskId: null, executionId: null },
            payload: {
              dispatchId: "dispatch_session_continued",
              runtimeSessionId: "runtime_session_continued",
              instanceId: "instance-session",
              installationId: "installation-session",
              kindId: "codex",
              dispatchKey: "session-continued",
              definitionSnapshotRef: "artifact:runtime-definition/session",
              definitionSnapshot: {
                schema: "agent-definition-snapshot/v1",
                configVersion: 1,
                instanceId: "instance-session",
                installationId: "installation-session",
                kindId: "codex",
                providerId: "openai",
                model: "gpt-5.6-sol",
                reasoningEffort: "high",
                endpointKind: "official",
                baseUrlHash: null,
                authMode: "subscription",
              },
            },
          };
          await assert.rejects(supervisor.request("runtimeIngress", { action }, runtimeBinding), {
            code: "authorization_denied",
          });
          const acceptedUma = seen.length;
          currentPerson = "another-person";
          await assert.rejects(supervisor.request("runtimeIngress", { action }, runtimeBinding), {
            code: "authorization_denied",
          });
          currentPerson = null;
          await assert.rejects(supervisor.request("runtimeIngress", { action }, runtimeBinding), {
            code: "authorization_denied",
          });
          assert.equal(
            seen.length,
            acceptedUma,
            "changed or ended host sessions cannot borrow the original runtime owner's authority",
          );
        }
        assert.ok(seen.every((authorization) => authorization === "Bearer live-token"));
      } finally {
        release();
        await supervisor?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        removeTempRepository(root);
      }
    });
  }

  for (const exitCode of [0, 1]) {
    test(
      `a node-origin DeepSeek worker settles after its spawn RPC returns (exit=${exitCode})`,
      { timeout: 20000 },
      async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "ha-writer-runtime-session-")),
          rootDir = canonicalRoot(root),
          repoId = workspaceId(`writer-runtime-${exitCode}`),
          terminal = Promise.withResolvers<{ payload: { runtimeSessionId: string; outcome: string } }>(),
          callbacks = new Map<string, { output?: (chunk: string) => void; exit?: (code: number | null) => void }>(),
          outcomes: string[] = [],
          server = createServer((_request, response) => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ result: true }));
          });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address() as import("node:net").AddressInfo,
          authority = openPersistentWriterEpoch({ stateRoot: path.join(root, "epochs"), holderId: "runtime-test" }),
          lease = authority.acquire(repoId),
          fence = {
            schema: "harness-writer-epoch-fence/v1" as const,
            stateRoot: path.join(root, "epochs"),
            repoId,
            epoch: lease.epoch,
            holderId: lease.holderId,
          },
          auth: DaemonAuthenticationContext = {
            transportKind: "unix-socket",
            unixSocketOwnerBoundary: {
              ownerUid: process.getuid?.() ?? 0,
              source: "unix-socket-filesystem-owner-boundary",
            },
            oidcPrincipal: {
              personId: "runtime-owner",
              subject: "runtime-owner",
              expiresAt: Date.now() + 60_000,
              accessToken: "original-token",
              authority: { url: `http://127.0.0.1:${address.port}`, realm: "harness", clientId: "harness-center" },
            },
            localSessionAccessToken: async () => "original-token",
          },
          definition = {
            schema: "agent-definition-snapshot/v1" as const,
            configVersion: 1,
            instanceId: "deepseek-worker",
            installationId: "deepseek-installation",
            kindId: "deepseek-harness" as const,
            providerId: "bailian",
            model: "deepseek-v4.1-flash",
            reasoningEffort: null,
            endpointKind: "official",
            baseUrlHash: null,
            authMode: "api-key" as const,
          },
          installation = {
            installationId: definition.installationId,
            kindId: definition.kindId,
            executablePath: "/fixture/deepseek-harness",
            version: "1.0.0",
            observedAt: "2026-11-02T00:00:00.000Z",
          };
        authority.close();
        let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined,
          refreshes = 0;
        try {
          initRepo(rootDir);
          mkdirSync(path.join(root, "worker"));
          supervisor = await openWriterSupervisor({
            repoId,
            rootDir,
            ownerId: "runtime-test",
            defaultWriterEpochFence: fence,
            bootstrap: resolveRepoBootstrap(
              { rootDir, repoId, personId: "runtime-owner", displayName: "Runtime" },
              auth,
            ),
            identitySession: async () => {
              throw new Error("node-origin runtime must not borrow the local operator");
            },
            runtimeInstances: () => [
              {
                schemaVersion: 2,
                instanceId: definition.instanceId,
                name: "DeepSeek",
                kindId: definition.kindId,
                installationId: definition.installationId,
                providerId: definition.providerId,
                models: [definition.model],
                defaultModel: definition.model,
                enabled: true,
                permissionMode: "bypass",
                codex: {},
                authMode: definition.authMode,
                authState: "configured",
                authReadiness: { status: "ready", code: null, hint: null },
                isolationState: "enforced",
              },
            ],
            prepareRuntimeLaunch: async (_instance, request) => ({
              definition,
              installation,
              executablePath: installation.executablePath,
              args: [],
              env: {},
              cwd: request.cwd,
              prompt: request.prompt,
            }),
            runtimeLaunch: (_launch, persistence): RuntimeProcess => {
              const listeners: { output?: (chunk: string) => void; exit?: (code: number | null) => void } = {},
                runtime = fixtureRuntimeProcess(t, persistence);
              callbacks.set(persistence.dispatchId, listeners);
              return {
                ...runtime,
                onOutput: (listener) => {
                  listeners.output = listener;
                },
                onErrorOutput: () => undefined,
                onExit: (listener) => {
                  listeners.exit = listener;
                },
              };
            },
            onRuntimeOutcome: (event) => {
              outcomes.push(event.payload.runtimeSessionId);
              terminal.resolve(event);
            },
          });
          const binding = {
            ...localDefaultBinding({
              ...auth,
              localSessionAccessToken: async () => {
                refreshes += 1;
                return "refreshed-owner-token";
              },
            }),
            source: { kind: "node" as const, nodeId: "request-origin" },
          };
          const settings = await supervisor.request<{ outcome: string }>(
            "run",
            { action: { kind: "settings-update", runtimeAllowedInstances: [definition.instanceId] } },
            binding,
          );
          assert.equal(settings.outcome, "applied", JSON.stringify(settings));
          const spawn = (dispatchKey: string) =>
            supervisor!.request<{ runtimeSessionId: string; dispatchId: string }>(
              "spawnRuntime",
              {
                runtimeInstanceId: definition.instanceId,
                cwd: { scope: "repo-relative", path: "worker" },
                prompt: "work",
                dispatchKey,
              },
              binding,
            );
          const first = await spawn("finished"),
            live = await spawn("still-live");
          assert.notEqual(first.runtimeSessionId, live.runtimeSessionId, "both spawn RPCs returned distinct sessions");
          assert.equal(callbacks.size, 2, "both workers registered before the exit signal");
          const atReceipt = refreshes,
            completed = callbacks.get(first.dispatchId)!;
          assert.deepEqual(readDispatchStreamHeader(rootDir, first.dispatchId)?.binding?.source, binding.source);
          completed.output!(
            [
              { type: "acp.session", sessionId: "provider-session" },
              {
                type: "acp.result",
                sessionId: "provider-session",
                stopReason: "end_turn",
                finalText: "done",
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            ]
              .map((frame) => JSON.stringify(frame))
              .join("\n") + "\n",
          );
          completed.exit!(exitCode);
          const observed = await terminal.promise;
          assert.equal(readDispatchStreamHeader(rootDir, first.dispatchId)?.executionOwner, "local");
          assert.equal(observed.payload.runtimeSessionId, first.runtimeSessionId);
          assert.equal(observed.payload.outcome, exitCode === 0 ? "succeeded" : "failed");
          assert.ok(refreshes > atReceipt, "exit publication refreshes the original session after the request ended");
          assert.deepEqual(outcomes, [first.runtimeSessionId], "the living sibling has no terminal outcome");
          assert.ok(callbacks.has(live.dispatchId));
        } finally {
          await supervisor?.close();
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
          removeTempRepository(root);
        }
      },
    );
  }
});
