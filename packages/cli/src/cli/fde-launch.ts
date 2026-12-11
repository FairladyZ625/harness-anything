import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { daemonIdFromEnv, daemonUserRoot } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { guiStdioLogPath } from "@harness-anything/daemon/internal/lifecycle-log";
import { startDetachedProcess } from "@harness-anything/daemon/internal/process-port";
import { cliErrorMessage } from "../cli-error.ts";
import { cliFailure } from "../cli-meta.ts";
import { startBrowserGuiBroker } from "./gui-browser-broker.ts";
import {
  awaitGuiLaunchReadiness,
  guiElectronRuntime,
  guiLaunchEnvironment,
  startGuiLaunchReadinessServer,
  type GuiElectronRuntime,
} from "./gui-launch.ts";

// dec_3F31A2184E7777459444545963/CH4: `ha fde` keeps its command contract and routes through the
// shared GUI launcher and loopback broker to the built-in Studio view `?mode=fde`.
type ReceiptEmitter = (receipt: Record<string, unknown>, json: boolean) => void;

export interface FdeBrowserServerHandle {
  readonly url: string;
  readonly close: () => Promise<void>;
}

export interface FdeElectronRuntime {
  readonly binary?: string;
  readonly installScript?: string;
  readonly remedy: string;
}

export interface FdeLaunchReadinessSignal {
  readonly ok: boolean;
  readonly mode?: string;
  readonly pid?: number;
  readonly reason?: string;
  readonly detail?: string;
}

export interface FdeLaunchDependencies {
  readonly fdePackageRoot?: string;
  readonly resolveFdePackageRoot?: () => string | undefined;
  readonly resolveElectronRuntime?: (fdePackageRoot: string) => FdeElectronRuntime;
  readonly startBrowserServer?: (options: {
    readonly fdePackageRoot: string;
    readonly rootDir: string;
    readonly port?: number;
  }) => Promise<FdeBrowserServerHandle>;
  readonly waitForBrowserClose?: (server: FdeBrowserServerHandle) => Promise<void>;
  readonly startDetached?: typeof startDetachedProcess;
  readonly waitForReady?: (context: {
    readonly child: ReturnType<typeof startDetachedProcess>;
    readonly logPath: string;
    readonly addr: string;
    readonly token: string;
  }) => Promise<FdeLaunchReadinessSignal>;
}

export async function runFdeLaunch(
  argv: readonly string[],
  dependencies: FdeLaunchDependencies,
  renderReceipt: ReceiptEmitter,
): Promise<number> {
  const json = argv.includes("--json");
  const finish = (receipt: Record<string, unknown>, exitCode: number) => {
    renderReceipt(
      {
        schema: "command-receipt/v2",
        command: "fde",
        outcome: receipt.ok === true ? "applied" : "rejected",
        ...receipt,
      },
      json,
    );
    return exitCode;
  };
  const reject = (errorCode: string, hint: string, exitCode = 1) =>
    finish(cliFailure("fde", errorCode, hint), exitCode);

  const launch = parseFdeLaunch(argv);
  if (!launch.ok) return reject(launch.code, launch.hint, 2);

  const fdePackageRoot = dependencies.fdePackageRoot ?? (dependencies.resolveFdePackageRoot ?? resolveFdePackageRoot)();
  if (!fdePackageRoot) {
    return reject(
      "fde_unavailable",
      "The desktop GUI package (@harness-anything/gui) is not installed in this checkout. " +
        "Build or install @harness-anything/gui, then retry `ha fde`.",
    );
  }

  const rendererBundle = path.join(fdePackageRoot, "dist/index.html");
  if (!existsSync(rendererBundle)) {
    return reject(
      "fde_build_failed",
      `The GUI renderer bundle ${rendererBundle} is missing. Run \`npm run build -w @harness-anything/gui\`, then retry \`ha fde\`.`,
    );
  }

  try {
    if (launch.browser) {
      const server = await (dependencies.startBrowserServer ?? startFdeBrowserServer)({
        fdePackageRoot,
        rootDir: launch.rootDir,
        ...(launch.port !== undefined ? { port: launch.port } : {}),
      });
      finish(
        {
          ok: true,
          command: "fde",
          mode: "browser",
          url: server.url,
          rootDir: launch.rootDir,
          summary: `Harness Anything FDE studio available at ${server.url}`,
        },
        0,
      );
      await (dependencies.waitForBrowserClose ?? waitForBrowserClose)(server);
      return 0;
    }

    const preloadBundle = path.join(fdePackageRoot, "dist-electron/electron-preload.cjs");
    const mainBundle = path.join(fdePackageRoot, "dist-electron/electron-main.js");
    if (!existsSync(preloadBundle) || !existsSync(mainBundle)) {
      return reject(
        "fde_build_failed",
        "The GUI desktop bundles are missing. Run `npm run build -w @harness-anything/gui`, then retry `ha fde`.",
      );
    }

    const electronRuntime = (dependencies.resolveElectronRuntime ?? resolveFdeElectronRuntime)(fdePackageRoot);
    if (!electronRuntime.binary) return reject("electron_unavailable", electronRuntime.remedy);

    const logPath = guiStdioLogPath(daemonUserRoot(), daemonIdFromEnv());
    return await launchDesktopFde({
      rootDir: launch.rootDir,
      explicitRoot: launch.explicitRoot,
      fdePackageRoot,
      mainBundle,
      electronRuntime,
      logPath,
      dependencies,
      finish,
      reject,
    });
  } catch (error) {
    reject("fde_launch_failed", `FDE studio could not start. Cause: ${cliErrorMessage(error)}`);
    return 1;
  }
}

function parseFdeLaunch(argv: readonly string[]):
  | {
      readonly ok: true;
      readonly rootDir: string;
      readonly explicitRoot: boolean;
      readonly browser: boolean;
      readonly port?: number;
    }
  | { readonly ok: false; readonly code: string; readonly hint: string } {
  let root: string | undefined;
  let port: number | undefined;
  let browser = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "fde" || value === "--json") continue;
    if (value === "--browser") {
      browser = true;
      continue;
    }
    if (value === "--port") {
      const supplied = argv[index + 1];
      if (!supplied || supplied.startsWith("-")) {
        return { ok: false, code: "missing_field", hint: "Add a TCP port number after --port." };
      }
      const parsed = Number(supplied);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        return { ok: false, code: "invalid_field", hint: "--port must be an integer between 0 and 65535." };
      }
      port = parsed;
      index += 1;
      continue;
    }
    if (value === "--root") {
      const supplied = argv[index + 1];
      if (!supplied || supplied.startsWith("-")) {
        return { ok: false, code: "missing_field", hint: "Add a workspace path after --root." };
      }
      if (root !== undefined) {
        return { ok: false, code: "invalid_field", hint: "Pass --root at most once to ha fde." };
      }
      root = supplied;
      index += 1;
      continue;
    }
    return {
      ok: false,
      code: "unsupported_command",
      hint: "Use `ha fde [--browser [--port <n>]] [--root <path>]`.",
    };
  }
  if (port !== undefined && !browser) {
    return { ok: false, code: "invalid_field", hint: "--port requires --browser." };
  }
  return {
    ok: true,
    rootDir: path.resolve(root ?? process.cwd()),
    explicitRoot: root !== undefined,
    browser,
    ...(port !== undefined ? { port } : {}),
  };
}

function tryResolvePackageJson(
  packageName: string,
): { readonly ok: true; readonly manifest: string } | { readonly ok: false } {
  try {
    return { ok: true, manifest: createRequire(import.meta.url).resolve(packageName) };
  } catch {
    return { ok: false };
  }
}

function resolveFdePackageRoot(): string | undefined {
  const packageName = ["@harness-anything", "gui", "package.json"].join("/");
  const resolved = tryResolvePackageJson(packageName);
  return resolved.ok ? path.dirname(resolved.manifest) : undefined;
}

async function startFdeBrowserServer(options: {
  readonly fdePackageRoot: string;
  readonly rootDir: string;
  readonly port?: number;
}): Promise<FdeBrowserServerHandle> {
  return startBrowserGuiBroker(options.fdePackageRoot, options.rootDir, undefined, {
    studio: "fde",
    distDir: path.join(options.fdePackageRoot, "dist"),
    ...(options.port !== undefined ? { port: options.port } : {}),
  });
}

function waitForBrowserClose(server: FdeBrowserServerHandle): Promise<void> {
  return new Promise((resolve) => {
    const close = () => void server.close().finally(resolve);
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  });
}

function resolveFdeElectronRuntime(fdePackageRoot: string): FdeElectronRuntime {
  const runtime: GuiElectronRuntime = guiElectronRuntime(fdePackageRoot);
  return { ...runtime, remedy: runtime.remedy.replaceAll("`ha gui`", "`ha fde`") };
}

async function launchDesktopFde(context: {
  readonly rootDir: string;
  readonly explicitRoot: boolean;
  readonly fdePackageRoot: string;
  readonly mainBundle: string;
  readonly electronRuntime: FdeElectronRuntime;
  readonly logPath: string;
  readonly dependencies: FdeLaunchDependencies;
  readonly finish: (receipt: Record<string, unknown>, exitCode: number) => number;
  readonly reject: (errorCode: string, hint: string, exitCode?: number) => number;
}): Promise<number> {
  const channel = await startGuiLaunchReadinessServer();
  try {
    const environment = guiLaunchEnvironment(context.rootDir, context.explicitRoot, channel.addr, channel.token);
    environment.HARNESS_GUI_STUDIO = "fde";
    const child = (context.dependencies.startDetached ?? startDetachedProcess)(
      context.electronRuntime.binary!,
      [context.mainBundle],
      environment,
      context.logPath,
      context.fdePackageRoot,
      false,
    );
    child.on?.("error", () => undefined);
    if (child.pid === undefined) {
      return context.reject("fde_launch_failed", `Electron at ${context.electronRuntime.binary} could not be started.`);
    }
    const signal = context.dependencies.waitForReady
      ? await context.dependencies.waitForReady({
          child,
          logPath: context.logPath,
          addr: channel.addr,
          token: channel.token,
        })
      : await awaitGuiLaunchReadiness({
          child,
          spawnedPid: child.pid,
          logPath: context.logPath,
          channel,
        });
    if (!signal.ok) {
      return context.reject(
        "fde_launch_failed",
        signal.detail ?? signal.reason ?? "FDE studio failed to become ready.",
      );
    }
    const activePid = signal.pid ?? child.pid;
    const mode = signal.mode ?? "desktop";
    return context.finish(
      {
        ok: true,
        command: "fde",
        mode,
        pid: activePid,
        log: context.logPath,
        rootDir: context.rootDir,
        summary: `Harness Anything FDE studio launched (pid ${activePid}) for ${context.rootDir}; logs: ${context.logPath}`,
      },
      0,
    );
  } finally {
    channel.close();
  }
}
