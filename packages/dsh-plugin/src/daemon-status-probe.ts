import { createHash } from "node:crypto";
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
  const hash = createHash("sha256").update(`${userRoot}\0${daemonId}`).digest("hex").slice(0, 16);
  const key = `u-${hash}`;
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
      void Promise.resolve(line)
        .then((raw) => {
          const parsed = JSON.parse(raw) as { result?: unknown; error?: { message?: string } };
          if (parsed.error) throw new Error(parsed.error.message ?? "daemon.status rejected");
          if (parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)) {
            return parsed.result as Record<string, unknown>;
          }
          throw new Error("Invalid daemon.status response");
        })
        .then(
          (result) => finish(null, result),
          (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
        );
    });
    socket.on("end", () => finish(new Error("daemon.status socket closed before response")));
  });
}
