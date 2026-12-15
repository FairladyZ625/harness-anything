// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ManagedRbacService, managedRbacVersions } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import type { ManagedRbacHost } from "../../authorization/src/keycloak/managed-host.ts";
import { stopManagedKeycloakOrphan } from "../../authorization/src/keycloak/managed-keycloak-orphan.ts";
import {
  createIdentityManagement,
  createIdentitySession,
  daemonOidcCenterSelections,
} from "../src/daemon-host/authorization-provider.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";

describe("managed-rbac-process-orphan.integration.test.ts", () => {
  test("Windows orphan ownership requires the exact Keycloak home property", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-keycloak-windows-ownership-")),
      java = path.join(parent, "runtime", "java", "bin", "java.exe"),
      keycloakHome = path.join(parent, "runtime", "keycloak"),
      keycloakToolsHome = path.join(parent, "runtime", "keycloak-tools"),
      taskkillCalls: string[][] = [];
    mkdirSync(path.dirname(java), { recursive: true });
    mkdirSync(keycloakHome, { recursive: true });
    mkdirSync(keycloakToolsHome, { recursive: true });
    writeFileSync(java, "fixture");
    const listeners = new Set([731]),
      host = windowsOrphanHost({
        java,
        commandLine: `java.exe -Dkc.home.dir=${keycloakToolsHome} -jar ${path.join(keycloakToolsHome, "diagnostic.jar")}`,
        listeners,
        taskkillCalls,
      });
    try {
      await assert.rejects(
        stopManagedKeycloakOrphan({
          host,
          root: parent,
          java,
          keycloakHome,
          ports: [62413, 62415],
          platform: "win32",
        }),
        (error: unknown) => (error as { readonly code?: string }).code === "rbac_port_in_use",
      );
      assert.equal(taskkillCalls.length, 0, "a sibling keycloak-tools process is never force-killed");

      listeners.clear();
      listeners.add(732);
      const managedHost = windowsOrphanHost({
        java,
        commandLine: managedWindowsCommandLine(keycloakHome),
        listeners,
        taskkillCalls,
      });
      await stopManagedKeycloakOrphan({
        host: managedHost,
        root: parent,
        java,
        keycloakHome,
        ports: [62413, 62415],
        platform: "win32",
      });
      assert.equal(taskkillCalls.length, 1, "the exact managed Keycloak process is eligible for tree cleanup");

      for (const commandLine of [
        `java.exe -Dnote="diagnostic -Dkc.home.dir=${keycloakHome} ignored" -jar "${keycloakHome}-tools\\diagnostic.jar"`,
        `java.exe -jar "${keycloakHome}-tools\\diagnostic.jar" -Dkc.home.dir=${keycloakHome}`,
        `java.exe -Dkc.home.dir="${keycloakHome}" -jar "${keycloakHome}\\..\\keycloak-tools\\diagnostic.jar"`,
        `java.exe -Dkc.home.dir="${keycloakHome}" -jar lib\\quarkus-run.jar`,
      ]) {
        taskkillCalls.length = 0;
        listeners.clear();
        listeners.add(734);
        const unrelatedHost = windowsOrphanHost({ java, commandLine, listeners, taskkillCalls });
        await assert.rejects(
          stopManagedKeycloakOrphan({
            host: unrelatedHost,
            root: parent,
            java,
            keycloakHome,
            ports: [62413],
            platform: "win32",
          }),
          (error: unknown) => (error as { readonly code?: string }).code === "rbac_port_in_use",
        );
        assert.equal(
          taskkillCalls.length,
          0,
          "quoted text, application arguments, and traversal never authorize taskkill",
        );
      }
    } finally {
      removeTempRepository(parent);
    }
  });

  test("Windows stop reaps a Keycloak descendant after its launcher exits", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-keycloak-windows-stop-")),
      root = path.join(parent, "rbac"),
      java = path.join(root, "runtime", "java", "bin", "java.exe"),
      keycloakHome = path.join(root, "runtime", "keycloak"),
      postgres = path.join(root, "runtime", "postgres", "bin", "postgres.exe"),
      keycloakLauncher = path.join(keycloakHome, "bin", "kc.bat"),
      listeners = new Set<number>(),
      taskkillCalls: string[][] = [],
      children: { readonly name: string; readonly child: ReturnType<typeof fakeChild> }[] = [];
    mkdirSync(path.dirname(java), { recursive: true });
    mkdirSync(path.dirname(postgres), { recursive: true });
    mkdirSync(path.dirname(keycloakLauncher), { recursive: true });
    writeFileSync(java, "fixture");
    writeFileSync(postgres, "fixture");
    writeFileSync(keycloakLauncher, "fixture");
    writeFileSync(
      path.join(root, "config.json"),
      `${JSON.stringify({
        schema: "harness-managed-rbac/v1",
        mode: "managed",
        url: "http://127.0.0.1:62413",
        realm: "harness",
        clientId: "harness-center",
        versions: managedRbacVersions,
        postgresPort: 62414,
        managementPort: 62415,
      })}\n`,
    );
    let keycloakChild: ReturnType<typeof fakeChild> | undefined;
    const host = windowsOrphanHost({
        java,
        commandLine: managedWindowsCommandLine(keycloakHome),
        listeners,
        taskkillCalls,
      }),
      service = new ManagedRbacService(parent, host, {
        platform: "win32",
        arch: "x64",
        spawn: ((command: string) => {
          const name = path.basename(command),
            child = fakeChild();
          children.push({ name, child });
          if (name === "kc.bat" || name === "powershell.exe") keycloakChild = child;
          setImmediate(() =>
            child.stdout.emit(
              "data",
              name === "postgres.exe" ? "database system is ready to accept connections" : "Keycloak 26 started in 1s",
            ),
          );
          return child;
        }) as typeof import("node:child_process").spawn,
      });
    try {
      await service.start();
      assert.ok(keycloakChild, "the Windows Keycloak launcher reached readiness");
      listeners.add(731);
      keycloakChild!.emit("exit", 0, null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const result = await service.stop();
      assert.deepEqual(result.stopped, ["keycloak", "postgres"]);
      assert.equal(taskkillCalls.length, 1, "stop scans and terminates the descendant after launcher exit");
      assert.equal(listeners.size, 0);
    } finally {
      await service.stop();
      removeTempRepository(parent);
    }
  });

  test("Windows stop rechecks an orphan when the launcher exits during taskkill", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-keycloak-windows-stop-race-")),
      root = path.join(parent, "rbac"),
      java = path.join(root, "runtime", "java", "bin", "java.exe"),
      keycloakHome = path.join(root, "runtime", "keycloak"),
      postgres = path.join(root, "runtime", "postgres", "bin", "postgres.exe"),
      keycloakLauncher = path.join(keycloakHome, "bin", "kc.bat"),
      listeners = new Set<number>(),
      taskkillCalls: string[][] = [];
    mkdirSync(path.dirname(java), { recursive: true });
    mkdirSync(path.dirname(postgres), { recursive: true });
    mkdirSync(path.dirname(keycloakLauncher), { recursive: true });
    writeFileSync(java, "fixture");
    writeFileSync(postgres, "fixture");
    writeFileSync(keycloakLauncher, "fixture");
    writeFileSync(
      path.join(root, "config.json"),
      `${JSON.stringify({
        schema: "harness-managed-rbac/v1",
        mode: "managed",
        url: "http://127.0.0.1:62413",
        realm: "harness",
        clientId: "harness-center",
        versions: managedRbacVersions,
        postgresPort: 62414,
        managementPort: 62415,
      })}\n`,
    );
    let keycloakChild: ReturnType<typeof fakeChild> | undefined,
      taskkillAttempt = 0;
    const host = windowsOrphanHost({
        java,
        commandLine: managedWindowsCommandLine(keycloakHome),
        listeners,
        taskkillCalls,
        onTaskkill: () => {
          taskkillAttempt += 1;
          if (taskkillAttempt === 1) {
            listeners.add(735);
            keycloakChild?.emit("exit", 0, null);
          }
        },
        failTreeTermination: true,
      }),
      service = new ManagedRbacService(parent, host, {
        platform: "win32",
        arch: "x64",
        spawn: ((command: string) => {
          const name = path.basename(command),
            child = fakeChild();
          if (name === "kc.bat" || name === "powershell.exe") keycloakChild = child;
          setImmediate(() =>
            child.stdout.emit(
              "data",
              name === "postgres.exe" ? "database system is ready to accept connections" : "Keycloak 26 started in 1s",
            ),
          );
          return child;
        }) as typeof import("node:child_process").spawn,
      });
    try {
      await service.start();
      assert.ok(keycloakChild);
      await service.stop();
      assert.equal(taskkillCalls.length, 2, "stop retries through the orphan scan after the first tree failure");
      assert.equal(listeners.size, 0, "the descendant listener is reaped before stop reports success");
    } finally {
      await service.stop();
      removeTempRepository(parent);
    }
  });

  test("Windows orphan cleanup reports a failed tree termination", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-keycloak-windows-failed-stop-")),
      java = path.join(parent, "runtime", "java", "bin", "java.exe"),
      keycloakHome = path.join(parent, "runtime", "keycloak"),
      listeners = new Set([733]),
      taskkillCalls: string[][] = [];
    mkdirSync(path.dirname(java), { recursive: true });
    mkdirSync(keycloakHome, { recursive: true });
    writeFileSync(java, "fixture");
    const host = windowsOrphanHost({
      java,
      commandLine: managedWindowsCommandLine(keycloakHome),
      listeners,
      taskkillCalls,
      failTreeTermination: true,
    });
    try {
      await assert.rejects(
        stopManagedKeycloakOrphan({
          host,
          root: parent,
          java,
          keycloakHome,
          ports: [62413],
          platform: "win32",
        }),
        (error: unknown) => (error as { readonly code?: string }).code === "rbac_keycloak_orphan_stop_failed",
      );
      assert.equal(taskkillCalls.length, 1);
    } finally {
      removeTempRepository(parent);
    }
  });

  test(
    "startup reaps a same-rbacRoot java orphan and stop releases its kc.sh child tree",
    {
      skip: process.platform === "win32" ? "requires POSIX process identity and signal semantics" : false,
      timeout: 90_000,
    },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-keycloak-orphan-")),
        [httpPort, managementPort] = await availablePorts(2),
        managed = prepareInstallation(path.join(parent, "managed-user"), httpPort!, managementPort!);
      compileFakeJava(managed.java);
      const managedService = createService(managed, true);
      let orphan: LaunchedFixture | undefined;
      try {
        orphan = await launchOrphan(managed);
        const orphanPid = orphan.pid;
        await managedService.service.start();
        await orphan.waitClosed;
        assert.equal(
          orphan.closed,
          true,
          "the old kc.sh launcher exited while its Java child held both ports; startup must reap that child",
        );
        const successorPid = Number(readFileSync(managed.pidFile, "utf8"));
        assert.notEqual(successorPid, orphanPid, "a new managed Keycloak process owns the recovered listener");

        await managedService.service.stop();
        assert.equal(await canConnect(httpPort!), false, "stop releases the Keycloak HTTP port after the shell exits");
        assert.equal(
          await canConnect(managementPort!),
          false,
          "stop releases the management port held by the kc.sh child process",
        );
      } finally {
        await stopManagedService(managedService, managed.pidFile);
        await terminateFixture(orphan);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "startup refuses a foreign Keycloak listener without signaling it",
    {
      skip: process.platform === "win32" ? "requires POSIX process identity and signal semantics" : false,
      timeout: 90_000,
    },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-keycloak-foreign-")),
        [httpPort, managementPort] = await availablePorts(2),
        managed = prepareInstallation(path.join(parent, "managed-user"), httpPort!, managementPort!),
        foreign = prepareInstallation(path.join(parent, "foreign-user"), httpPort!, managementPort!);
      compileFakeJava(managed.java);
      compileFakeJava(foreign.java);
      const blockedService = createService(managed, false);
      let foreignOwner: LaunchedFixture | undefined;
      try {
        foreignOwner = await launchOrphan(foreign);
        await assert.rejects(blockedService.service.start(), (error: unknown) => {
          const failure = error as { readonly code?: string; readonly message?: string };
          assert.equal(failure.code, "rbac_port_in_use");
          assert.match(failure.message ?? "", new RegExp(String(httpPort), "u"));
          return true;
        });
        process.kill(foreignOwner.pid, 0);
        assert.equal(await canConnect(httpPort!), true, "a listener outside this rbacRoot remains alive");
        assert.equal(foreignOwner.closed, false);
      } finally {
        await blockedService.service.stop();
        await terminateFixture(foreignOwner);
        removeTempRepository(parent);
      }
    },
  );

  interface Installation {
    readonly userRoot: string;
    readonly root: string;
    readonly java: string;
    readonly launcher: string;
    readonly pidFile: string;
    readonly httpPort: number;
    readonly managementPort: number;
  }

  interface LaunchedFixture {
    readonly process: ChildProcess;
    readonly pid: number;
    readonly closed: boolean;
    readonly waitClosed: Promise<void>;
  }

  interface ManagedServiceFixture {
    readonly service: ReturnType<typeof createIdentityManagement>;
    readonly children: readonly {
      readonly process: ChildProcess;
      readonly waitClosed: Promise<void>;
      readonly closed: boolean;
    }[];
  }

  function managedWindowsCommandLine(keycloakHome: string): string {
    return `java.exe -Dkc.home.dir="${keycloakHome}" -Dkc.http-port=62413 -cp "${path.join(
      keycloakHome,
      "lib",
      "quarkus-run.jar",
    )}" io.quarkus.runner.GeneratedMain`;
  }

  function fakeChild(): ChildProcess {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      pid: 740,
      kill: (signal?: NodeJS.Signals) => {
        child.exitCode = 0;
        child.signalCode = signal ?? null;
        setImmediate(() => child.emit("exit", child.exitCode, child.signalCode));
        return true;
      },
    });
    return child as unknown as ChildProcess;
  }

  function windowsOrphanHost(input: {
    readonly java: string;
    readonly commandLine: string;
    readonly listeners: Set<number>;
    readonly taskkillCalls: string[][];
    readonly failTreeTermination?: boolean;
    readonly onTaskkill?: () => void;
  }): ManagedRbacHost {
    return {
      runProcessText: () => "",
      runProcessTextAsync: async () => "",
      runProcessExitAsync: async (command, args) => {
        if (command === "taskkill.exe") {
          input.taskkillCalls.push([...args]);
          input.onTaskkill?.();
          if (!input.failTreeTermination || input.taskkillCalls.length > 1) input.listeners.clear();
          return {
            exitCode: input.failTreeTermination && input.taskkillCalls.length === 1 ? 1 : 0,
            stdout: "",
            stderr: "",
          };
        }
        if (command === "netstat.exe") {
          const rows = [...input.listeners].flatMap((pid) => [
            `  TCP    127.0.0.1:62413    0.0.0.0:0    LISTENING    ${pid}`,
            `  TCP    127.0.0.1:62415    0.0.0.0:0    LISTENING    ${pid}`,
          ]);
          return { exitCode: 0, stdout: rows.join("\r\n"), stderr: "" };
        }
        if (command !== "powershell.exe") return { exitCode: 0, stdout: "", stderr: "" };
        const script = args.at(-1) ?? "";
        if (script.includes("Get-Process -Id"))
          return { exitCode: input.failTreeTermination ? 0 : 1, stdout: "", stderr: "" };
        if (script.includes("Get-CimInstance"))
          return {
            exitCode: input.listeners.size > 0 ? 0 : 1,
            stdout: JSON.stringify({ path: input.java, commandLine: input.commandLine }),
            stderr: "",
          };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      validateCertificateNames: () => undefined,
      mapListenerBindError: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    };
  }

  const fakeJavaSource = String.raw`
  #include <arpa/inet.h>
  #include <stdio.h>
  #include <stdlib.h>
  #include <sys/socket.h>
  #include <unistd.h>

  static int listen_on(int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0), reuse = 1;
    struct sockaddr_in address = {0};
    if (fd < 0) return -1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons((unsigned short)port);
    if (bind(fd, (struct sockaddr *)&address, sizeof(address)) != 0 || listen(fd, 8) != 0) {
      close(fd);
      return -1;
    }
    return fd;
  }

  int main(int argc, char **argv) {
    if (argc < 5) return 2;
    int http = listen_on(atoi(argv[1]));
    int management = listen_on(atoi(argv[2]));
    if (http < 0 || management < 0) return 3;
    FILE *pid_file = fopen(argv[3], "w");
    if (!pid_file) return 4;
    fprintf(pid_file, "%ld\n", (long)getpid());
    fclose(pid_file);
    printf("Keycloak 26 started in 1s\n");
    fflush(stdout);
    for (;;) pause();
  }
  `;

  function prepareInstallation(userRoot: string, httpPort: number, managementPort: number): Installation {
    const root = path.join(userRoot, "rbac"),
      java = path.join(root, "runtime", "java", "bin", "java"),
      launcher = path.join(root, "runtime", "keycloak", "bin", "kc.sh"),
      pidFile = path.join(root, "runtime", "keycloak", "fixture.pid"),
      postgres = path.join(root, "runtime", "postgres", "bin", "postgres");
    mkdirSync(path.dirname(java), { recursive: true });
    mkdirSync(path.dirname(launcher), { recursive: true });
    mkdirSync(path.dirname(postgres), { recursive: true });
    writeFileSync(postgres, "fixture");
    writeFileSync(
      path.join(root, "config.json"),
      `${JSON.stringify({
        schema: "harness-managed-rbac/v1",
        mode: "managed",
        url: `http://127.0.0.1:${httpPort}`,
        realm: "harness",
        clientId: "harness-center",
        versions: managedRbacVersions,
        postgresPort: 1,
        managementPort,
      })}\n`,
    );
    writeFileSync(
      launcher,
      [
        "#!/bin/sh",
        'if [ "${KC_ORPHAN_CHILD:-}" = "1" ]; then',
        '  "$JAVA_HOME/bin/java" "$KC_HTTP_PORT" "$KC_HTTP_MANAGEMENT_PORT" "$KC_PID_FILE" "-Dkc.home.dir=$PWD" &',
        "  exit 0",
        "fi",
        'if [ "${KC_WAIT_CHILD:-}" = "1" ]; then',
        '  "$JAVA_HOME/bin/java" "$KC_HTTP_PORT" "$KC_HTTP_MANAGEMENT_PORT" "$KC_PID_FILE" "-Dkc.home.dir=$PWD" &',
        "  child=$!",
        '  wait "$child"',
        "  exit $?",
        "fi",
        'exec "$JAVA_HOME/bin/java" "$KC_HTTP_PORT" "$KC_HTTP_MANAGEMENT_PORT" "$KC_PID_FILE" "-Dkc.home.dir=$PWD"',
        "",
      ].join("\n"),
    );
    chmodSync(launcher, 0o755);
    return { userRoot, root, java, launcher, pidFile, httpPort, managementPort };
  }

  function compileFakeJava(binary: string): void {
    execFileSync("cc", ["-O2", "-x", "c", "-o", binary, "-"], {
      input: fakeJavaSource,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  function createService(installation: Installation, waitForChild: boolean): ManagedServiceFixture {
    const children: { process: ChildProcess; waitClosed: Promise<void>; closed: boolean }[] = [],
      service = createIdentityManagement(installation.userRoot, {
        spawn: ((command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
          if (path.basename(command).startsWith("postgres")) return readyPostgresChild();
          const child = spawn(command, [...args], {
            ...options,
            env: {
              ...options?.env,
              KC_PID_FILE: installation.pidFile,
              ...(waitForChild ? { KC_WAIT_CHILD: "1" } : {}),
            },
          });
          const state = { closed: false },
            waitClosed = onceClosed(child, state);
          children.push({
            process: child,
            get closed() {
              return state.closed;
            },
            waitClosed,
          });
          return child;
        }) as typeof spawn,
      });
    return { service, children };
  }

  function readyPostgresChild(): ChildProcess {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: (signal?: NodeJS.Signals) => {
        setImmediate(() => {
          child.exitCode = 0;
          child.emit("exit", 0, signal ?? null);
        });
        return true;
      },
    });
    setImmediate(() => child.stdout.emit("data", "database system is ready to accept connections"));
    return child as unknown as ChildProcess;
  }

  async function launchOrphan(installation: Installation): Promise<LaunchedFixture> {
    const launcherProcess = spawn(installation.launcher, [], {
        cwd: path.dirname(path.dirname(installation.launcher)),
        env: {
          ...globalThis.process.env,
          JAVA_HOME: path.dirname(path.dirname(installation.java)),
          KC_HTTP_PORT: String(installation.httpPort),
          KC_HTTP_MANAGEMENT_PORT: String(installation.managementPort),
          KC_PID_FILE: installation.pidFile,
          KC_ORPHAN_CHILD: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }),
      ready = new Promise<void>((resolve, reject) => {
        launcherProcess.stdout?.on("data", (chunk: Buffer | string) => {
          if (/Keycloak .* started in/u.test(chunk.toString())) resolve();
        });
        launcherProcess.once("error", reject);
      }),
      exited = new Promise<void>((resolve) => launcherProcess.once("exit", () => resolve()));
    let closed = false;
    const waitClosed = new Promise<void>((resolve) =>
      launcherProcess.once("close", () => {
        closed = true;
        resolve();
      }),
    );
    await Promise.all([ready, exited]);
    return {
      process: launcherProcess,
      pid: Number(readFileSync(installation.pidFile, "utf8")),
      get closed() {
        return closed;
      },
      waitClosed,
    };
  }

  async function availablePorts(count: number): Promise<number[]> {
    const servers: ReturnType<typeof createServer>[] = [],
      ports: number[] = [];
    try {
      while (ports.length < count) {
        const server = createServer();
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("loopback port allocation failed");
        if (!ports.includes(address.port)) {
          ports.push(address.port);
          servers.push(server);
        } else {
          await closeServer(server);
        }
      }
    } finally {
      await Promise.all(servers.map(closeServer));
    }
    return ports;
  }

  function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }

  function canConnect(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
  }

  async function terminateFixture(fixture: LaunchedFixture | undefined): Promise<void> {
    if (!fixture || fixture.closed) return;
    try {
      process.kill(fixture.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await fixture.waitClosed;
  }

  async function stopManagedService(fixture: ManagedServiceFixture, pidFile: string): Promise<void> {
    await fixture.service.stop();
    if (fixture.children.some(({ closed }) => !closed)) {
      try {
        const pid = Number(readFileSync(pidFile, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH" && (error as NodeJS.ErrnoException).code !== "ENOENT")
          throw error;
      }
    }
    await Promise.all(fixture.children.map(({ waitClosed }) => waitClosed));
  }

  function onceClosed(child: ChildProcess, state: { closed: boolean }): Promise<void> {
    return new Promise((resolve) =>
      child.once("close", () => {
        state.closed = true;
        resolve();
      }),
    );
  }
});

// Consolidated verbatim from packages/daemon/test/managed-rbac-listener-authorization.integration.test.ts
describe("managed-rbac-listener-authorization.integration.test.ts", () => {
  test("the first-admin window closes and later listener changes require fleet policy", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-rbac-listener-auth-")),
      configFile = path.join(userRoot, "rbac", "config.json");
    mkdirSync(path.dirname(configFile), { recursive: true });
    writeFileSync(
      configFile,
      JSON.stringify({
        schema: "harness-managed-rbac/v1",
        mode: "managed",
        url: "http://127.0.0.1:1",
        realm: "harness",
        clientId: "harness-center",
        versions: managedRbacVersions,
        postgresPort: 2,
        managementPort: 3,
        stopped: true,
      }),
    );
    let session: string | undefined;
    const keycloak = fakeKeycloak("http://127.0.0.1:1/realms/harness");
    let invalidMembership = false;
    const signedIn = (roles: readonly string[], personId = "person-owner"): string =>
        JSON.stringify({
          schema: "harness-oidc-session/v3",
          issuer: "http://127.0.0.1:1/realms/harness",
          accessToken: `token-${personId}`,
          refreshToken: `token-${personId}`,
          subject: personId,
          personId,
          expiresAt: Date.now() + 3_600_000,
          sessionExpiresAt: Date.now() + 3_600_000,
          roles,
        }),
      oidc = createIdentitySession(userRoot, {
        fetch: (async (input, init) => {
          const url = String(input);
          if (url.endsWith("/.well-known/openid-configuration"))
            return Response.json({ issuer: "http://127.0.0.1:1/realms/harness" });
          if (invalidMembership && new URL(url).pathname === "/admin/realms/harness/users") return Response.json({});
          return keycloak.fetch(input, init);
        }) as typeof fetch,
        sessionStore: () => ({
          read: () => session,
          write: (value) => void (session = value),
          delete: () => void (session = undefined),
          retireBootstrap: () => undefined,
        }),
      });
    writeFileSync(path.join(userRoot, "rbac", "center-client-secret"), "fixture-secret");
    const before = readFileSync(configFile, "utf8"),
      host = await openDaemonHost({ daemonId: "listener-authorization", userRoot, oidc }),
      change = {
        rootDir: userRoot,
        operation: "listener-set",
        listenAddress: "127.0.0.1",
        hostname: "center.example.test",
        port: 8443,
        certificateFile: "/nonexistent/center.crt",
        certificateKeyFile: "/nonexistent/center.key",
      } as const;
    try {
      const current = String((await host.manageRbac({ operation: "listener" }, auth)).version);
      // D1 reaches the original TLS validation while there is no administrator.
      await assert.rejects(host.manageRbac({ ...change, expectedVersion: current }, auth), {
        code: "rbac_listener_invalid",
      });
      assert.throws(() => host.manageRbac({ ...change, expectedVersion: current }, { transportKind: "fleet-tls" }), {
        code: "local_transport_required",
      });
      const administrator = {
        operation: "bootstrap-admin",
        username: "owner",
        email: "owner@example.invalid",
        displayName: "Owner",
        password: "private-test-password",
        personId: "person-owner",
      } as const;
      // Both operations are submitted before the first succeeds; the queued listener must observe its result.
      const results = await Promise.allSettled([
        host.manageRbac(administrator, auth),
        host.manageRbac(administrator, auth),
        host.manageRbac({ ...change, expectedVersion: current }, auth),
      ]);
      assert.equal(results[0]!.status, "fulfilled");
      assert.equal(JSON.stringify(results[0]).includes(administrator.password), false);
      assert.equal(results[1]!.status, "rejected");
      assert.equal((results[1] as PromiseRejectedResult).reason.code, "bootstrap_admin_closed");
      assert.equal(results[2]!.status, "rejected");
      assert.equal((results[2] as PromiseRejectedResult).reason.code, "authentication_required");
      assert.equal((await oidc.bootstrapStatus()).required, false);
      assert.equal(keycloak.realmRoles.has("access-admin"), false);
      keycloak.interactiveSession("person-owner", "bootstrap-login", "http://127.0.0.1:1");
      keycloak.account("person-member");
      session = signedIn(["access-admin"], "person-member");
      await assert.rejects(host.manageRbac({ ...change, expectedVersion: current }, auth), {
        code: "authorization_denied",
      });
      await assert.rejects(
        host.manageRbac(
          {
            rootDir: userRoot,
            mode: "external",
            url: "https://identity.example.test",
            realm: "fleet",
            clientId: "harness-center",
            clientSecret: "unused",
          },
          auth,
        ),
        {
          code: "authorization_denied",
        },
      );
      // An access administrator's request is the one that reaches the listener: it is judged on its content.
      session = signedIn([]);
      await assert.rejects(host.manageRbac({ ...change, expectedVersion: current }, auth), {
        code: "rbac_listener_invalid",
      });
      assert.equal((await host.manageRbac({ ...change, expectedVersion: "stale" }, auth)).code, "version_conflict");
      session = JSON.stringify({ ...JSON.parse(signedIn([])), expiresAt: Date.now() - 1 });
      await assert.rejects(host.manageRbac({ ...change, expectedVersion: current }, auth), {
        code: "rbac_listener_invalid",
      });
      assert.equal(
        JSON.parse(session!).refreshToken,
        "token-person-owner",
        "renewal inside the listener queue finishes without nesting the queue",
      );
      invalidMembership = true;
      await assert.rejects(host.manageRbac({ ...change, expectedVersion: current }, auth), {
        name: "TypeError",
      });
      await assert.rejects(host.manageRbac(administrator, auth), { name: "TypeError" });
      assert.equal(readFileSync(configFile, "utf8"), before);
    } finally {
      await host.close();
      removeTempRepository(userRoot);
    }
  });

  function freePort(): Promise<number> {
    return new Promise((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
  }

  test("local socket owner recovers a managed listener whose private key was deleted from a registered repository context", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-listener-recover-")),
      userRoot = path.join(parent, "user"),
      rootDir = path.join(parent, "repo"),
      externalDir = path.join(parent, "external-tls"),
      externalCert = path.join(externalDir, "oidc.crt"),
      externalKey = path.join(externalDir, "oidc.key"),
      rbacRoot = path.join(userRoot, "rbac"),
      configFile = path.join(rbacRoot, "config.json"),
      repoId = "listener-recovery";
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    mkdirSync(path.join(rbacRoot, "runtime", "postgres", "bin"), { recursive: true });
    writeFileSync(path.join(rbacRoot, "runtime", "postgres", "bin", "postgres"), "");
    mkdirSync(externalDir, { recursive: true });
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        externalKey,
        "-out",
        externalCert,
        "-subj",
        "/CN=center.example.test",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:center.example.test,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    chmodSync(externalKey, 0o600);
    writeFileSync(
      configFile,
      `${JSON.stringify(
        {
          schema: "harness-managed-rbac/v1",
          mode: "managed",
          url: "http://127.0.0.1:1",
          realm: "harness",
          clientId: "harness-center",
          versions: managedRbacVersions,
          postgresPort: 2,
          managementPort: 3,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(path.join(rbacRoot, "center-client-secret"), "fixture-secret");
    const keycloak = fakeKeycloak("http://127.0.0.1:1/realms/harness");
    const fetchPort: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/realms/harness") return Response.json({ realm: "harness" }, { status: 200 });
      return keycloak.fetch(input, init);
    }) as typeof fetch;
    const runtimePlatform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      runtimeArch = process.arch === "x64" ? "x64" : "arm64";
    const managedRbac = createIdentityManagement(userRoot, {
      fetch: fetchPort,
      platform: runtimePlatform,
      arch: runtimeArch,
      spawn: ((command: string) => {
        const name = path.basename(command),
          child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            kill: () => setImmediate(() => child.emit("exit", 0)),
          });
        setImmediate(() =>
          name.startsWith("postgres")
            ? child.stdout.emit("data", "database system is ready to accept connections")
            : child.stdout.emit("data", "Keycloak 26 started in 1s"),
        );
        return child;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    const oidc = createIdentitySession(userRoot, { fetch: fetchPort });
    const initialPort = await freePort();
    await managedRbac.run({
      operation: "listener-set",
      certificateMode: "domain",
      listenAddress: "127.0.0.1",
      hostname: "center.example.test",
      port: initialPort,
      certificateFile: externalCert,
      certificateKeyFile: externalKey,
      expectedVersion: String((await managedRbac.run({ operation: "listener" })).version),
    });
    // External deletion no longer breaks restarts because the listener cert/key were copied into rbac/listener/.
    removeTempRepository(externalDir);
    await managedRbac.stop();

    const managedConfig = JSON.parse(readFileSync(configFile, "utf8")) as {
      listener: { certificateFile: string; certificateKeyFile: string };
    };
    assert.equal(managedConfig.listener.certificateFile.startsWith(path.join(rbacRoot, "listener")), true);
    assert.equal(managedConfig.listener.certificateKeyFile.startsWith(path.join(rbacRoot, "listener")), true);
    // Now physically delete the managed private key so resume() fails with rbac_listener_key_exposed.
    rmSync(managedConfig.listener.certificateKeyFile, { force: true });

    const host = await openDaemonHost({
      daemonId: "listener-recovery",
      userRoot,
      oidc,
      managedRbac,
      runtimeDiscover: () => [],
    });
    try {
      await host.attachmentsSettled();
      // Normal repository RPCs still observe the broken resume failure.
      const blocked = await host.run(repoId, { kind: "task-list" }, auth);
      assert.equal(blocked.outcome, "op_rejected");
      assert.equal(blocked.code, "rbac_listener_key_exposed");

      // sessionPrincipal must not deadlock listener/listener-set inside a registered repository context.
      assert.equal(
        await host.sessionPrincipal(auth, "daemon.rbac.manage", { operation: "listener", rootDir }),
        undefined,
      );
      assert.equal(
        await host.sessionPrincipal(auth, "daemon.rbac.manage", { operation: "listener-set", rootDir }),
        undefined,
      );

      // JSON-RPC dispatch for listener and listener-set also skips sessionPrincipal deadlock.
      const protocolVersion = currentDaemonProtocolVersion;
      const rpc = createJsonRpcProtocolServer({
        host,
        authContext: { ...auth },
        sessionPrincipal: (method, params) => host.sessionPrincipal(auth, method, params),
        emit: async () => {},
        build: daemonBuildStamp(),
      });
      await rpc.handle({
        jsonrpc: "2.0",
        id: "hello",
        method: "protocol.hello",
        params: { protocolVersion },
      });
      const listenerReply = (await rpc.handle({
        jsonrpc: "2.0",
        id: "read-listener",
        method: "daemon.rbac.manage",
        params: { operation: "listener", rootDir },
      })) as { result?: { ok?: boolean; version?: string }; error?: unknown };
      assert.equal(listenerReply.error, undefined, JSON.stringify(listenerReply));
      assert.equal(listenerReply.result?.ok, true);
      const brokenVersion = String(listenerReply.result?.version);

      // Remote fleet-tls, non-owner local sockets, and unix-socket callers missing owner boundary are all refused (RBAC-08).
      assert.throws(
        () =>
          host.manageRbac(
            { operation: "listener-set", expectedVersion: brokenVersion },
            { transportKind: "fleet-tls" },
          ),
        {
          code: "local_transport_required",
        },
      );
      await assert.rejects(
        host.manageRbac(
          { operation: "listener-set", expectedVersion: brokenVersion },
          { transportKind: "unix-socket", unixSocketOwnerBoundary: { ownerUid: (process.getuid?.() ?? 1000) + 1 } },
        ),
        { code: "authentication_required" },
      );
      await assert.rejects(
        host.manageRbac(
          { operation: "listener-set", expectedVersion: brokenVersion },
          { transportKind: "unix-socket" },
        ),
        { code: "authentication_required" },
      );

      // Recover via self-signed over JSON-RPC from within the registered repository context (without rootDir too),
      // and verify recovery runs on the OIDC write queue and synchronously binds the new authority before returning (RBAC-09).
      const recoveredPort = await freePort();
      const recoveredReply = (await rpc.handle({
        jsonrpc: "2.0",
        id: "recover-self-signed",
        method: "daemon.rbac.manage",
        params: {
          operation: "listener-set",
          certificateMode: "self-signed",
          listenAddress: "127.0.0.1",
          hostname: "center.example.test",
          port: recoveredPort,
          expectedVersion: brokenVersion,
        },
      })) as {
        result?: { ok?: boolean; certificateMode?: string; version?: string };
        error?: unknown;
      };
      assert.equal(recoveredReply.error, undefined, JSON.stringify(recoveredReply));
      assert.equal(recoveredReply.result?.ok, true);
      assert.equal(recoveredReply.result?.certificateMode, "self-signed");
      assert.equal((await host.manageRbac({ operation: "health" }, auth)).ready, true);
      const selfSignedConfig = JSON.parse(readFileSync(configFile, "utf8")) as {
        listener: { certificateFile: string; certificateKeyFile: string };
      };
      const selfSignedPem = readFileSync(selfSignedConfig.listener.certificateFile, "utf8");
      assert.equal(
        daemonOidcCenterSelections(userRoot).read()?.authority.browserUrl,
        `https://center.example.test:${recoveredPort}`,
      );
      assert.equal(
        daemonOidcCenterSelections(userRoot).read()?.authority.certificate,
        selfSignedPem,
        "recovered center selection carries the new listener certificate immediately",
      );

      // Corrupting the existing self-signed material (both files present with 0600 key) is also detected and repaired,
      // even when RPC explicitly passes mode=managed (RBAC-07), and serializes with concurrent OIDC queue work (RBAC-09).
      writeFileSync(selfSignedConfig.listener.certificateFile, "corrupted-pem\n");
      writeFileSync(selfSignedConfig.listener.certificateKeyFile, "corrupted-key\n", { mode: 0o600 });
      chmodSync(selfSignedConfig.listener.certificateKeyFile, 0o600);
      const corruptedRead = (await rpc.handle({
        jsonrpc: "2.0",
        id: "read-corrupted-listener",
        method: "daemon.rbac.manage",
        params: { operation: "listener", mode: "managed", rootDir },
      })) as { result?: { ok?: boolean; version?: string }; error?: unknown };
      assert.equal(corruptedRead.error, undefined, JSON.stringify(corruptedRead));
      assert.equal(corruptedRead.result?.ok, true);
      const repairedPort = await freePort();
      const repairPromise = host.manageRbac(
        {
          operation: "listener-set",
          mode: "managed",
          rootDir,
          certificateMode: "self-signed",
          listenAddress: "127.0.0.1",
          hostname: "center.example.test",
          port: repairedPort,
          expectedVersion: String(corruptedRead.result?.version),
        },
        auth,
      );
      const queuedAfter = oidc.serialize(async () => {
        // Because repairPromise enters OIDC's write queue synchronously before any await, queuedAfter cannot
        // execute until repairPromise has generated the new certificate, updated config, and synced #centerIdentity.
        const repairedConfig = JSON.parse(readFileSync(configFile, "utf8")) as {
          listener: { certificateFile: string; certificateKeyFile: string };
        };
        assert.notEqual(repairedConfig.listener.certificateFile, selfSignedConfig.listener.certificateFile);
        assert.equal(existsSync(selfSignedConfig.listener.certificateFile), false);
        const diskCert = readFileSync(repairedConfig.listener.certificateFile, "utf8");
        assert.notEqual(diskCert, "corrupted-pem\n");
        const authority = oidc.discovery("edge-node");
        assert.equal(authority?.url, `https://center.example.test:${repairedPort}`);
        const selection = daemonOidcCenterSelections(userRoot).read(rootDir);
        assert.equal(selection?.authority.browserUrl, `https://center.example.test:${repairedPort}`);
        return { diskCert, authority, selection, repairedConfig };
      });
      const [repairedReply, queuedState] = await Promise.all([repairPromise, queuedAfter]);
      assert.equal(repairedReply.ok, true);
      const repairedPem = readFileSync(queuedState.repairedConfig.listener.certificateFile, "utf8");
      assert.equal(queuedState.diskCert, repairedPem);
      assert.equal(queuedState.authority?.certificate, repairedPem);
      assert.equal(queuedState.selection?.authority.certificate, repairedPem);

      // Delete the new self-signed key too and verify loopback recovery also succeeds and clears the listener binding.
      rmSync(queuedState.repairedConfig.listener.certificateKeyFile, { force: true });
      const loopbackVersion = String((await host.manageRbac({ operation: "listener", rootDir }, auth)).version);
      const loopbackRecovered = await host.manageRbac(
        { operation: "listener-set", rootDir, expectedVersion: loopbackVersion },
        auth,
      );
      assert.equal(loopbackRecovered.ok, true);
      assert.equal(loopbackRecovered.listener, null);
      assert.equal(daemonOidcCenterSelections(userRoot).read(rootDir)?.authority.certificate, undefined);
      assert.equal(daemonOidcCenterSelections(userRoot).read(rootDir)?.authority.url, "http://127.0.0.1:1");
      assert.equal((await host.manageRbac({ operation: "health" }, auth)).ready, true);

      // Once recovered and an administrator exists, non-broken listener-set enforces OIDC access-admin again.
      keycloak.account("person-owner");
      keycloak.accessAdmin("person-owner");
      assert.equal(existsSync(queuedState.repairedConfig.listener.certificateKeyFile), false);
      await assert.rejects(
        host.manageRbac({ operation: "listener-set", expectedVersion: String(loopbackRecovered.version) }, auth),
        { code: "authentication_required" },
      );
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("listener recovery rechecks authorization after both queues (RBAC-14)", { timeout: 90_000 }, async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-queue-toctou-")),
      userRoot = path.join(parent, "user"),
      rootDir = path.join(parent, "repo"),
      sources = path.join(parent, "sources"),
      rbacRoot = path.join(userRoot, "rbac"),
      configFile = path.join(rbacRoot, "config.json"),
      repoId = "queue-toctou";
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    mkdirSync(path.join(rbacRoot, "runtime", "postgres", "bin"), { recursive: true });
    writeFileSync(path.join(rbacRoot, "runtime", "postgres", "bin", "postgres"), "");
    mkdirSync(sources, { recursive: true });
    const certA = path.join(sources, "a.crt"),
      keyA = path.join(sources, "a.key");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyA,
        "-out",
        certA,
        "-subj",
        "/CN=center.example.test",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:center.example.test,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    chmodSync(keyA, 0o600);
    writeFileSync(
      configFile,
      `${JSON.stringify(
        {
          schema: "harness-managed-rbac/v1",
          mode: "managed",
          url: "http://127.0.0.1:1",
          realm: "harness",
          clientId: "harness-center",
          versions: managedRbacVersions,
          postgresPort: 2,
          managementPort: 3,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(path.join(rbacRoot, "center-client-secret"), "fixture-secret");

    const keycloak = fakeKeycloak("http://127.0.0.1:1/realms/harness");
    keycloak.account("person-owner");
    keycloak.accessAdmin("person-owner");
    keycloak.account("person-member");
    let session: string | undefined, waitForManagedReadiness: (() => Promise<void>) | undefined;

    const fetchPort: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/realms/harness") {
        await waitForManagedReadiness?.();
        return Response.json({ realm: "harness" }, { status: 200 });
      }
      return keycloak.fetch(input, init);
    }) as typeof fetch;

    const runtimePlatform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      runtimeArch = process.arch === "x64" ? "x64" : "arm64";
    const managedRbac = createIdentityManagement(userRoot, {
      fetch: fetchPort,
      platform: runtimePlatform,
      arch: runtimeArch,
      spawn: ((command: string) => {
        const name = path.basename(command),
          child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            kill: () => setImmediate(() => child.emit("exit", 0)),
          });
        setImmediate(() =>
          name.startsWith("postgres")
            ? child.stdout.emit("data", "database system is ready to accept connections")
            : child.stdout.emit("data", "Keycloak 26 started in 1s"),
        );
        return child;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    const oidc = createIdentitySession(userRoot, {
      fetch: fetchPort,
      sessionStore: () => ({
        read: () => session,
        write: (value) => void (session = value),
        delete: () => void (session = undefined),
        retireBootstrap: () => undefined,
      }),
    });
    await managedRbac.run({
      operation: "listener-set",
      certificateMode: "domain",
      listenAddress: "127.0.0.1",
      hostname: "center.example.test",
      port: await freePort(),
      certificateFile: certA,
      certificateKeyFile: keyA,
      expectedVersion: String((await managedRbac.run({ operation: "listener" })).version),
    });
    const managedConfig = JSON.parse(readFileSync(configFile, "utf8")) as {
      listener: { certificateKeyFile: string };
    };
    const host = await openDaemonHost({
      daemonId: "queue-toctou",
      userRoot,
      oidc,
      managedRbac,
      runtimeDiscover: () => [],
    });
    try {
      await host.attachmentsSettled();
      // Break key permissions so owner recovery appears eligible at enqueue time.
      chmodSync(managedConfig.listener.certificateKeyFile, 0o644);
      const brokenVersion = String((await host.manageRbac({ operation: "listener", rootDir }, auth)).version);

      let releaseQueue!: () => void;
      const blockingWork = oidc.serialize(
        () =>
          new Promise<void>((resolve) => {
            releaseQueue = resolve;
          }),
      );
      const unauthenticatedQueued = host.manageRbac(
        {
          operation: "listener-set",
          rootDir,
          certificateMode: "self-signed",
          listenAddress: "127.0.0.1",
          hostname: "center.example.test",
          port: await freePort(),
          expectedVersion: brokenVersion,
        },
        auth,
      );
      // Repair key mode while the unauthenticated call waits behind blockingWork in OIDC's serializer.
      chmodSync(managedConfig.listener.certificateKeyFile, 0o600);
      releaseQueue();
      await blockingWork;
      await assert.rejects(unauthenticatedQueued, { code: "authentication_required" });

      // Now test a queued signed-in non-admin whose listener becomes healthy before reaching the queue head.
      chmodSync(managedConfig.listener.certificateKeyFile, 0o644);
      session = JSON.stringify({
        schema: "harness-oidc-session/v3",
        issuer: "http://127.0.0.1:1/realms/harness",
        accessToken: "token-person-member",
        refreshToken: "token-person-member",
        subject: "person-member",
        personId: "person-member",
        expiresAt: Date.now() + 3_600_000,
        sessionExpiresAt: Date.now() + 3_600_000,
        roles: ["access-admin"],
      });
      let releaseMemberQueue!: () => void;
      const blockingMemberWork = oidc.serialize(
        () =>
          new Promise<void>((resolve) => {
            releaseMemberQueue = resolve;
          }),
      );
      const memberQueued = host.manageRbac(
        {
          operation: "listener-set",
          rootDir,
          certificateMode: "self-signed",
          listenAddress: "127.0.0.1",
          hostname: "center.example.test",
          port: await freePort(),
          expectedVersion: brokenVersion,
        },
        auth,
      );
      chmodSync(managedConfig.listener.certificateKeyFile, 0o600);
      releaseMemberQueue();
      await blockingMemberWork;
      await assert.rejects(memberQueued, { code: "authorization_denied" });

      // The same non-admin can enter owner recovery while the key is missing. Hold a real
      // managed start in its readiness probe so that the lifecycle queue still owns the write.
      const probeEntered = Promise.withResolvers<void>(),
        releaseProbe = Promise.withResolvers<void>(),
        reachedLifecycle = Promise.withResolvers<void>(),
        previousKey = readFileSync(managedConfig.listener.certificateKeyFile),
        configBefore = readFileSync(configFile, "utf8"),
        recoveryPort = await freePort();
      waitForManagedReadiness = () => {
        probeEntered.resolve();
        return releaseProbe.promise;
      };
      const blockingStart = managedRbac.run({ operation: "start" });
      const originalRun = managedRbac.run.bind(managedRbac);
      t.mock.method(managedRbac, "run", (...args: Parameters<typeof managedRbac.run>) => {
        const queued = originalRun(...args);
        if (args[0].operation === "listener-set") reachedLifecycle.resolve();
        return queued;
      });
      try {
        await Promise.race([
          probeEntered.promise,
          blockingStart.then(() => assert.fail("managed start finished without entering readiness")),
        ]);
        rmSync(managedConfig.listener.certificateKeyFile);
        const recovery = host.manageRbac(
          {
            operation: "listener-set",
            rootDir,
            certificateMode: "self-signed",
            listenAddress: "127.0.0.1",
            hostname: "center.example.test",
            port: recoveryPort,
            expectedVersion: brokenVersion,
          },
          auth,
        );
        await Promise.race([
          reachedLifecycle.promise,
          recovery.then(() => assert.fail("recovery has not entered the lifecycle queue")),
        ]);
        writeFileSync(managedConfig.listener.certificateKeyFile, previousKey, { mode: 0o600 });
        releaseProbe.resolve();
        await assert.rejects(recovery, { code: "authorization_denied" });
        assert.equal(readFileSync(configFile, "utf8"), configBefore);
        assert.equal(await blockingStart.then((result) => result.ready), true);
      } finally {
        releaseProbe.resolve();
        await Promise.allSettled([blockingStart]);
      }
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("post-commit authority sync failures defer cleanly without RPC error or memory/disk split-brain (RBAC-17)", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-pending-sync-")),
      userRoot = path.join(parent, "user"),
      rootDir = path.join(parent, "repo"),
      rbacRoot = path.join(userRoot, "rbac"),
      configFile = path.join(rbacRoot, "config.json"),
      repoId = "pending-sync";
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    mkdirSync(path.join(rbacRoot, "runtime", "postgres", "bin"), { recursive: true });
    writeFileSync(path.join(rbacRoot, "runtime", "postgres", "bin", "postgres"), "");
    writeFileSync(
      configFile,
      `${JSON.stringify(
        {
          schema: "harness-managed-rbac/v1",
          mode: "managed",
          url: "http://127.0.0.1:1",
          realm: "harness",
          clientId: "harness-center",
          versions: managedRbacVersions,
          postgresPort: 2,
          managementPort: 3,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(path.join(rbacRoot, "center-client-secret"), "fixture-secret");

    const keycloak = fakeKeycloak("http://127.0.0.1:1/realms/harness");
    let failDiscovery = false;
    const fetchPort: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/realms/harness") return Response.json({ realm: "harness" }, { status: 200 });
      if (failDiscovery && url.pathname.endsWith("/.well-known/openid-configuration"))
        return new Response("unavailable", { status: 503 });
      return keycloak.fetch(input, init);
    }) as typeof fetch;

    const runtimePlatform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      runtimeArch = process.arch === "x64" ? "x64" : "arm64";
    const managedRbac = createIdentityManagement(userRoot, {
      fetch: fetchPort,
      platform: runtimePlatform,
      arch: runtimeArch,
      spawn: ((command: string) => {
        const name = path.basename(command),
          child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            kill: () => setImmediate(() => child.emit("exit", 0)),
          });
        setImmediate(() =>
          name.startsWith("postgres")
            ? child.stdout.emit("data", "database system is ready to accept connections")
            : child.stdout.emit("data", "Keycloak 26 started in 1s"),
        );
        return child;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    const oidc = createIdentitySession(userRoot, { fetch: fetchPort });
    const host = await openDaemonHost({
      daemonId: "pending-sync",
      userRoot,
      oidc,
      managedRbac,
      runtimeDiscover: () => [],
    });
    const selectionsDir = path.join(rbacRoot, "oidc-centers");
    try {
      await host.attachmentsSettled();
      // Seed initial loopback center selection before inducing post-commit discovery outage.
      await oidc.status(rootDir);
      const initialVersion = String((await host.manageRbac({ operation: "listener", rootDir }, auth)).version);
      const port1 = await freePort();
      failDiscovery = true;
      const partial = (await host.manageRbac(
        {
          operation: "listener-set",
          rootDir,
          certificateMode: "self-signed",
          listenAddress: "127.0.0.1",
          hostname: "center-1.example.test",
          port: port1,
          expectedVersion: initialVersion,
        },
        auth,
      )) as {
        ok?: boolean;
        version?: string;
        authoritySync?: { ok?: boolean; pending?: boolean; code?: string };
      };
      assert.equal(partial.ok, true);
      assert.equal(partial.authoritySync?.ok, false);
      assert.equal(partial.authoritySync?.pending, true);
      assert.equal(partial.authoritySync?.code, "oidc_discovery_unavailable");

      // Listener config is already committed on disk; reusing the old expectedVersion must conflict.
      const conflict = await host.manageRbac(
        {
          operation: "listener-set",
          rootDir,
          certificateMode: "self-signed",
          listenAddress: "127.0.0.1",
          hostname: "center-1.example.test",
          port: port1,
          expectedVersion: initialVersion,
        },
        auth,
      );
      assert.equal(conflict.ok, false);
      assert.equal(conflict.code, "version_conflict");

      // Once discovery recovers, follow-up OIDC sync persists the pending target cleanly.
      failDiscovery = false;
      await oidc.status(rootDir);
      assert.equal(oidc.discovery("edge-node")?.url, `https://center-1.example.test:${port1}`);
      assert.equal(
        daemonOidcCenterSelections(userRoot).read(rootDir)?.authority.browserUrl,
        `https://center-1.example.test:${port1}`,
      );

      // Now test oidc-centers directory write failure: selection must NOT stick in memory if disk write fails.
      if (process.platform !== "win32") {
        chmodSync(selectionsDir, 0o500);
        const port2 = await freePort();
        const writeDeferred = (await host.manageRbac(
          {
            operation: "listener-set",
            rootDir,
            certificateMode: "self-signed",
            listenAddress: "127.0.0.1",
            hostname: "center-2.example.test",
            port: port2,
            expectedVersion: String(partial.version),
          },
          auth,
        )) as {
          ok?: boolean;
          version?: string;
          authoritySync?: { ok?: boolean; pending?: boolean };
        };
        assert.equal(writeDeferred.ok, true);
        assert.equal(writeDeferred.authoritySync?.ok, false);
        assert.equal(writeDeferred.authoritySync?.pending, true);
        assert.equal(oidc.discovery("edge-node")?.url, `https://center-2.example.test:${port2}`);
        assert.equal(daemonOidcCenterSelections(userRoot).read(rootDir), undefined);
        const selector = daemonOidcCenterSelections(userRoot);
        assert.throws(() =>
          selector.write(rootDir, {
            issuer: `https://center-2.example.test:${port2}/realms/harness`,
            authority: { url: "http://127.0.0.1:1", realm: "harness", clientId: "harness-gui" },
          }),
        );
        assert.equal(selector.read(rootDir), undefined);

        chmodSync(selectionsDir, 0o700);
        await oidc.status(rootDir);
        assert.equal(oidc.discovery("edge-node")?.url, `https://center-2.example.test:${port2}`);
        assert.equal(
          daemonOidcCenterSelections(userRoot).read(rootDir)?.authority.browserUrl,
          `https://center-2.example.test:${port2}`,
        );
      }
    } finally {
      if (existsSync(selectionsDir) && process.platform !== "win32") chmodSync(selectionsDir, 0o700);
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("daemon host diagnoses and recovers a FIFO listener certificate without blocking (RBAC-18)", async () => {
    if (process.platform === "win32") return;
    const parent = mkdtempSync(path.join(tmpdir(), "ha-rbac-fifo-host-")),
      userRoot = path.join(parent, "user"),
      rootDir = path.join(parent, "repo"),
      rbacRoot = path.join(userRoot, "rbac"),
      listenerDir = path.join(rbacRoot, "listener"),
      fifoCert = path.join(listenerDir, "blocked.fifo"),
      sources = path.join(parent, "sources"),
      certFile = path.join(sources, "cert.crt"),
      keyFile = path.join(sources, "cert.key"),
      configFile = path.join(rbacRoot, "config.json"),
      repoId = "fifo-recovery";
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    mkdirSync(path.join(rbacRoot, "runtime", "postgres", "bin"), { recursive: true });
    writeFileSync(path.join(rbacRoot, "runtime", "postgres", "bin", "postgres"), "");
    mkdirSync(listenerDir, { recursive: true, mode: 0o700 });
    mkdirSync(sources, { recursive: true });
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
        "/CN=center.example.test",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:center.example.test,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    chmodSync(keyFile, 0o600);
    execFileSync("mkfifo", [fifoCert]);
    writeFileSync(
      configFile,
      `${JSON.stringify(
        {
          schema: "harness-managed-rbac/v1",
          mode: "managed",
          url: "http://127.0.0.1:1",
          realm: "harness",
          clientId: "harness-center",
          versions: managedRbacVersions,
          postgresPort: 2,
          managementPort: 3,
          listener: {
            address: "127.0.0.1",
            hostname: "center.example.test",
            port: 8443,
            certificateFile: fifoCert,
            certificateKeyFile: keyFile,
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(path.join(rbacRoot, "center-client-secret"), "fixture-secret");
    const keycloak = fakeKeycloak("http://127.0.0.1:1/realms/harness"),
      fetchPort: typeof fetch = (async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/realms/harness") return Response.json({ realm: "harness" }, { status: 200 });
        return keycloak.fetch(input, init);
      }) as typeof fetch,
      managedRbac = createIdentityManagement(userRoot, {
        fetch: fetchPort,
        platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
        arch: process.arch === "x64" ? "x64" : "arm64",
        spawn: ((command: string) => {
          const name = path.basename(command),
            child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              kill: () => setImmediate(() => child.emit("exit", 0)),
            });
          setImmediate(() =>
            name.startsWith("postgres")
              ? child.stdout.emit("data", "database system is ready to accept connections")
              : child.stdout.emit("data", "Keycloak 26 started in 1s"),
          );
          return child;
        }) as unknown as typeof import("node:child_process").spawn,
      }),
      oidc = createIdentitySession(userRoot, { fetch: fetchPort }),
      host = await openDaemonHost({
        daemonId: "fifo-recovery",
        userRoot,
        oidc,
        managedRbac,
        runtimeDiscover: () => [],
      });
    try {
      await host.attachmentsSettled();
      const diagnosed = await host.manageRbac({ operation: "listener", rootDir }, auth);
      assert.equal(diagnosed.ok, true);
      assert.equal(existsSync(fifoCert), true);
      const recovered = await host.manageRbac(
        { operation: "listener-set", rootDir, expectedVersion: String(diagnosed.version) },
        auth,
      );
      assert.equal(recovered.ok, true);
      assert.equal(recovered.listener, null);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });
});
