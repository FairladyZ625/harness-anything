import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileDurably } from "@harness-anything/storage";
import { acquireDaemonProcessLock } from "./daemon-singleton.ts";
import { closeDaemonOutputFd, openDaemonOutputFd } from "./lifecycle-log.ts";

interface FeishuBridgeConfig {
  readonly mode: "ws";
  readonly appId: string;
  readonly appSecret: string;
  readonly chatId: string;
  readonly defaultRepo: string;
  readonly repos: Readonly<Record<string, string>>;
  readonly allowedSenders: readonly string[];
}

interface BridgeState {
  readonly pid: number;
  readonly startedAt: string;
  readonly logPath: string;
  readonly port: number;
  readonly token: string;
  readonly stoppedAt?: string;
}

const senderGrantPattern = /^oc_[A-Za-z0-9_-]+=ou_[A-Za-z0-9_-]+$/u;

export async function runFeishuBridgeCommand(
  argv: readonly string[],
  input: {
    readonly rootDir: string;
    readonly userRoot: string;
    readonly bridgeAssets: string;
    readonly ensureSdk: () => Promise<unknown>;
  },
): Promise<number> {
  const action = argv[2];
  if (action === "help" || action === undefined) {
    console.log(feishuBridgeHelp());
    return 0;
  }
  const paths = bridgePaths(input.userRoot),
    rootDir = path.resolve(input.rootDir),
    bridgeAssets = input.bridgeAssets;
  if (action === "init")
    return withLifecycleLock(paths, () => initializeBridge(argv.slice(3), rootDir, paths, bridgeAssets));
  if (action === "check") return checkBridge(paths.configPath, bridgeAssets, input.ensureSdk);
  if (action === "start") return withLifecycleLock(paths, () => startBridge(paths, rootDir, bridgeAssets));
  if (action === "status") return reportBridgeStatus(paths);
  if (action === "stop") return withLifecycleLock(paths, () => stopBridge(paths));
  if (action === "restart") {
    return withLifecycleLock(paths, async () => {
      const stopped = await stopBridge(paths, false);
      return stopped === 0 ? startBridge(paths, rootDir, bridgeAssets) : stopped;
    });
  }
  console.error("Use `ha channel feishu init|check|start|status|stop|restart`.");
  return 2;
}

async function initializeBridge(
  argv: readonly string[],
  rootDir: string,
  paths: ReturnType<typeof bridgePaths>,
  bridgeAssets: string,
): Promise<number> {
  const values = parseInitializationArguments(argv);
  const secretEnv = values["app-secret-env"] ?? "FEISHU_APP_SECRET";
  const appSecret = process.env[secretEnv];
  if (!values["app-id"] || !appSecret || !values["chat-id"]) {
    console.error(`Set ${secretEnv} in the current environment and supply --app-id and --chat-id.`);
    return 2;
  }
  const repos: Record<string, string> = {};
  for (const assignment of values.repo ?? []) {
    const divider = assignment.indexOf("=");
    const id = assignment.slice(0, divider);
    const repoPath = assignment.slice(divider + 1);
    if (divider <= 0 || !/^[A-Za-z0-9._-]+$/u.test(id) || !repoPath.trim()) {
      console.error(`Invalid --repo value "${assignment}". Expected <id>=<path>.`);
      return 2;
    }
    Object.defineProperty(repos, id, {
      value: path.resolve(rootDir, repoPath),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (Object.keys(repos).length === 0) repos.default = rootDir;
  const defaultRepo = values["default-repo"] ?? Object.keys(repos)[0]!;
  if (!Object.hasOwn(repos, defaultRepo)) {
    console.error(`Unknown --default-repo "${defaultRepo}".`);
    return 2;
  }
  const allowedSenders = values["allow-sender"] ?? [];
  if (allowedSenders.some((grant) => !senderGrantPattern.test(grant))) {
    console.error("--allow-sender must use the exact <chat-id>=<open-id> form.");
    return 2;
  }
  const config: FeishuBridgeConfig = {
    mode: "ws",
    appId: values["app-id"],
    appSecret,
    chatId: values["chat-id"],
    defaultRepo,
    repos,
    allowedSenders,
  };
  try {
    await checkCredentials(config, bridgeAssets);
  } catch (error) {
    console.error(`Feishu credentials could not be verified: ${safeErrorMessage(error, config.appSecret)}`);
    return 1;
  }
  writeFileDurably(paths.configPath, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  console.log(`Feishu bridge configuration saved in the current user's HA data directory.`);
  console.log(
    "Next: review Feishu app scopes and subscribe to im.message.receive_v1, then run ha channel feishu check.",
  );
  return 0;
}

async function checkBridge(
  configPath: string,
  bridgeAssets: string,
  ensureSdk: () => Promise<unknown>,
): Promise<number> {
  let config: FeishuBridgeConfig | undefined;
  try {
    config = readBridgeConfiguration(configPath);
    await checkCredentials(config, bridgeAssets);
    await ensureSdk();
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ERR_MODULE_NOT_FOUND") {
      console.error(
        "Optional @larksuiteoapi/node-sdk is missing. Run `npm install` at the repository root, then retry.",
      );
      return 1;
    }
    console.error(`Feishu bridge check failed: ${safeErrorMessage(error, config?.appSecret)}`);
    return 1;
  }
  console.log("Feishu credentials are valid and the optional long-connection SDK is available.");
  console.log(
    "In Feishu Open Platform, enable im:message.receive_v1 and message send permissions, then subscribe to im.message.receive_v1.",
  );
  return 0;
}

async function startBridge(
  paths: ReturnType<typeof bridgePaths>,
  rootDir: string,
  bridgeAssets: string,
): Promise<number> {
  const current = readBridgeState(paths.statePath);
  if (current && !current.stoppedAt && (await requestBridge(current, "status"))) {
    console.log(`Feishu bridge is already running (pid ${current.pid}).`);
    return 0;
  }
  try {
    readBridgeConfiguration(paths.configPath);
  } catch (error) {
    console.error(`Run ha channel feishu init first. ${safeErrorMessage(error)}`);
    return 1;
  }
  const workerPath = path.join(bridgeAssets, "feishu-ceo-bridge-worker.mjs");
  const token = randomUUID();
  const child = launchBridge(workerPath, paths, rootDir, token);
  try {
    const port = await waitForBridgeReady(child);
    const pid = child.pid;
    if (pid === undefined) throw new Error("Feishu bridge did not provide a process ID.");
    saveBridgeState(paths.statePath, { pid, port, token, logPath: paths.logPath, startedAt: new Date().toISOString() });
    await new Promise<void>((resolve, reject) => {
      child.send("persisted", (error) => (error ? reject(error) : resolve()));
    });
    child.unref();
  } catch (error) {
    child.kill();
    console.error(`Could not start Feishu bridge: ${safeErrorMessage(error)}. Log: ${paths.logPath}`);
    return 1;
  }
  console.log(`Feishu bridge started (pid ${String(child.pid)}). Log: ${paths.logPath}`);
  return 0;
}

function launchBridge(workerPath: string, paths: ReturnType<typeof bridgePaths>, rootDir: string, token: string) {
  const logFd = openDaemonOutputFd(paths.logPath);
  try {
    return spawn(process.execPath, [workerPath, paths.configPath], {
      cwd: rootDir,
      detached: true,
      stdio: ["ignore", logFd, logFd, "ipc"],
      windowsHide: true,
      env: { ...process.env, HA_FEISHU_BRIDGE_TOKEN: token },
    });
  } finally {
    closeDaemonOutputFd(logFd);
  }
}

async function waitForBridgeReady(child: ChildProcess): Promise<number> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
  try {
    const [port] = await Promise.race([
      once(child, "message", { signal }),
      once(child, "exit", { signal }).then(([code]) => {
        throw new Error(`Feishu bridge exited during startup (code ${String(code)}).`);
      }),
    ]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new Error("Feishu bridge did not provide a valid control port.");
    return port as number;
  } finally {
    controller.abort();
  }
}

async function stopBridge(paths: ReturnType<typeof bridgePaths>, report = true): Promise<number> {
  const state = readBridgeState(paths.statePath);
  if (!state || state.stoppedAt) {
    if (report) console.log("Feishu bridge is not running.");
    return 0;
  }
  try {
    if (!(await requestBridge(state, "stop"))) {
      if (report) console.log("Feishu bridge is not running.");
      return 0;
    }
    saveBridgeState(paths.statePath, { ...state, stoppedAt: new Date().toISOString() });
    if (report) console.log("Feishu bridge stopped.");
    return 0;
  } catch (error) {
    console.error(`Could not stop Feishu bridge: ${safeErrorMessage(error)}`);
    return 1;
  }
}

async function reportBridgeStatus(paths: ReturnType<typeof bridgePaths>): Promise<number> {
  const state = readBridgeState(paths.statePath);
  if (state && !state.stoppedAt && (await requestBridge(state, "status"))) {
    console.log(`Feishu bridge is running (pid ${state.pid}, since ${state.startedAt}). Log: ${state.logPath}`);
    return 0;
  }
  if (!state) console.log("Feishu bridge is not configured or running.");
  else if (state.stoppedAt) console.log(`Feishu bridge is stopped. Last log: ${state.logPath}`);
  else console.log(`Feishu bridge exited unexpectedly. Last log: ${state.logPath}`);
  return 0;
}

function readBridgeState(statePath: string): BridgeState | null {
  if (!existsSync(statePath)) return null;
  return JSON.parse(readFileSync(statePath, "utf8")) as BridgeState;
}

function saveBridgeState(statePath: string, state: BridgeState): void {
  writeFileDurably(statePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

function requestBridge(state: BridgeState, action: "status" | "stop"): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: state.port });
    const signal = AbortSignal.timeout(3_000);
    let reply = "";
    let connected = false;
    const abort = () => socket.destroy(new Error(`Feishu bridge ${action} timed out after 3 seconds.`));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("connect", () => {
      connected = true;
      socket.write(state.token + action);
    });
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      reply += chunk;
      if (reply.length > 2) socket.destroy(new Error("Invalid Feishu bridge control response."));
    });
    socket.once("error", (error) => {
      if (!connected && isErrorCode(error, "ECONNREFUSED")) resolve(false);
      else reject(error);
    });
    socket.once("close", (failed) => {
      signal.removeEventListener("abort", abort);
      if (failed) return;
      if (reply === "OK") resolve(true);
      else reject(new Error("Feishu bridge closed the control connection without acknowledgement."));
    });
  });
}

function bridgePaths(userRoot: string) {
  const directory = path.join(path.resolve(userRoot), "integrations", "feishu");
  return {
    configPath: path.join(directory, "config.json"),
    statePath: path.join(directory, "bridge-state.json"),
    logPath: path.join(directory, "bridge.log"),
    lockPath: path.join(directory, "bridge-control.lock"),
  };
}

async function withLifecycleLock(
  paths: ReturnType<typeof bridgePaths>,
  operation: () => Promise<number>,
): Promise<number> {
  const lock = await acquireDaemonProcessLock(paths.lockPath);
  if (!lock.owner) {
    console.error("Another Feishu bridge lifecycle command is in progress.");
    return 1;
  }
  try {
    return await operation();
  } finally {
    lock.release();
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === code;
}

function parseInitializationArguments(argv: readonly string[]): {
  readonly "app-id"?: string;
  readonly "app-secret-env"?: string;
  readonly "chat-id"?: string;
  readonly "default-repo"?: string;
  readonly repo: readonly string[];
  readonly "allow-sender": readonly string[];
} {
  const values: Record<string, string | string[]> = {};
  const repeatedOptions = new Set(["repo", "allow-sender"]);
  const acceptedOptions = new Set(["app-id", "app-secret-env", "chat-id", "default-repo", "repo", "allow-sender"]);
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index]!;
    if (!option.startsWith("--")) throw new Error(`Unexpected positional argument "${option}".`);
    const name = option.slice(2);
    if (!acceptedOptions.has(name)) throw new Error(`Unknown option "${option}".`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${option} requires a value.`);
    index += 1;
    if (repeatedOptions.has(name)) {
      const entries = values[name] ?? (values[name] = []);
      if (Array.isArray(entries)) entries.push(value);
    } else {
      if (Object.hasOwn(values, name)) throw new Error(`${option} may only be supplied once.`);
      values[name] = value;
    }
  }
  return {
    ...values,
    repo: Array.isArray(values.repo) ? values.repo : [],
    "allow-sender": Array.isArray(values["allow-sender"]) ? values["allow-sender"] : [],
  };
}

function readBridgeConfiguration(configPath: string): FeishuBridgeConfig {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as FeishuBridgeConfig;
  if (config.mode !== "ws" || !config.appId || !config.appSecret || !config.chatId)
    throw new Error("Configuration requires app id, app secret, and proactive chat id.");
  if (!config.repos || !Object.hasOwn(config.repos, config.defaultRepo))
    throw new Error("Default repository is not configured.");
  if (!Array.isArray(config.allowedSenders) || config.allowedSenders.some((grant) => !senderGrantPattern.test(grant)))
    throw new Error("Sender grants must use exact <chat-id>=<open-id> pairs.");
  return config;
}

async function checkCredentials(config: FeishuBridgeConfig, bridgeAssets: string): Promise<void> {
  const bridgePath = path.join(bridgeAssets, "feishu-ceo-bridge.mjs");
  const bridge = (await import(pathToFileURL(bridgePath).href)) as {
    createFeishuApiClient(options: { appId: string; appSecret: string }): { getTenantAccessToken(): Promise<string> };
  };
  await bridge.createFeishuApiClient({ appId: config.appId, appSecret: config.appSecret }).getTenantAccessToken();
}

function safeErrorMessage(error: unknown, secret = ""): string {
  if (error instanceof SyntaxError) return "Feishu bridge configuration is not valid JSON.";
  if (error instanceof Error) {
    const redacted = secret ? error.message.replaceAll(secret, "[redacted]") : error.message;
    return redacted.replace(/(?:appSecret|secret|token)[^\s]*/giu, "credential");
  }
  return "unknown error";
}

function feishuBridgeHelp(): string {
  return [
    "Usage: ha channel feishu <init|check|start|status|stop|restart>",
    "",
    "init --app-id <id> --chat-id <id> [--app-secret-env <name>] [--repo <id>=<path>]... [--default-repo <id>] [--allow-sender <chat-id>=<open-id>]...",
    "The app secret is read from the named environment variable, never from command arguments.",
    "Configuration and process state are kept under the current user's HA data directory.",
  ].join(os.EOL);
}
