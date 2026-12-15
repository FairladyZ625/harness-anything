import { hash } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** Resolve the local daemon JSON-RPC endpoint without importing the daemon composition root. */
export function resolveLocalDaemonStatusEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const injected = env.HARNESS_DAEMON_ENDPOINT?.trim();
  if (injected) return injected;
  const userRoot = path.resolve(env.HARNESS_DAEMON_USER_ROOT || path.join(os.homedir(), ".harness"));
  const daemonId = env.HARNESS_DAEMON_ID || "default";
  const digest = hash("sha256", `${userRoot}\0${daemonId}`, "hex").slice(0, 16);
  const key = `u-${digest}`;
  if (platform === "win32") return `\\\\.\\pipe\\harness-anything-${key}`;
  const uid = process.getuid?.() ?? 0;
  return path.join("/tmp", `harness-anything-${uid}`, `daemon-${uid}-${key}.sock`);
}

/** Query local daemon.status directly over the local socket/pipe with bounded timeout. */
export function probeLocalDaemonStatus(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 1_000,
): Promise<Record<string, unknown>> {
  const endpoint = resolveLocalDaemonStatusEndpoint(env);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buffer = "";
    let settled = false;
    const finish = (error: Error | null, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? {});
    };
    const timer = setTimeout(() => finish(new Error("daemon.status probe timed out")), timeoutMs);
    timer.unref?.();
    socket.on("error", (error) => finish(error));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.status", params: {} })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      let parsed: { result?: unknown; error?: { message?: string } };
      try {
        parsed = JSON.parse(line) as { result?: unknown; error?: { message?: string } };
      } catch (error: unknown) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return error;
      }
      if (parsed.error) finish(new Error(parsed.error.message ?? "daemon.status rejected"));
      else if (parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)) {
        finish(null, parsed.result as Record<string, unknown>);
      } else {
        finish(new Error("Invalid daemon.status response"));
      }
    });
    socket.on("end", () => finish(new Error("daemon.status socket closed before response")));
  });
}
