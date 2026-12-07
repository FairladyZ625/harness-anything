import path from "node:path";
import {
  localUserDaemonEndpoint,
  resolveLocalDaemonTarget,
} from "@harness-anything/daemon/internal/client/local-daemon-target";
import { requestDaemonJsonRpcAt } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { daemonFailure, daemonOption } from "./control-support.ts";

export async function fleetBackupControl(
  argv: readonly string[],
  operation: "pull" | "restore",
  userRoot: string,
  daemonId: string,
  finish: (receipt: Record<string, unknown>, exitCode: number) => number,
): Promise<number> {
  const command = `daemon-fleet-edge-backup-${operation}`,
    method = `daemon.fleet.edge.backup.${operation}`,
    flag = (name: string) => daemonOption(argv, name),
    isolationRoot = flag("--isolation-root"),
    manifestSha256 = flag("--manifest-sha256");
  if (operation === "restore" && !isolationRoot)
    return finish(daemonFailure(command, "missing_field", "Provide --isolation-root for the recovery drill."), 2);
  const target = await resolveLocalDaemonTarget({
    rootDir: path.resolve(flag("--root") ?? process.cwd()),
    repoIdOverride: flag("--repo"),
    registrationMode: "remote-edge",
    userRoot,
    daemonId,
  });
  const result = await requestDaemonJsonRpcAt(
    target.socketPath ?? localUserDaemonEndpoint(userRoot, daemonId),
    method,
    {
      payload: {
        repoId: target.repoId,
        workspaceRoot: target.canonicalRoot,
        ...(isolationRoot ? { isolationRoot: path.resolve(isolationRoot) } : {}),
        ...(manifestSha256 ? { manifestSha256 } : {}),
      },
    },
    75,
    undefined,
    undefined,
    false,
    command,
  );
  return finish(result, result.ok === true ? 0 : 1);
}
