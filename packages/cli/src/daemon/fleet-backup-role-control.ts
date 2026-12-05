import path from "node:path";
import {
  fleetEdgeBackupDirectory,
  readFleetEdgeConfig,
  updateFleetEdgeBackupRole,
} from "@harness-anything/daemon/internal/client/fleet-edge-config";
import { resolveLocalDaemonTarget } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { daemonFailure, daemonOption } from "./control-support.ts";

export async function fleetBackupRoleControl(
  argv: readonly string[],
  userRoot: string,
  daemonId: string,
  finish: (receipt: Record<string, unknown>, exitCode: number) => number,
): Promise<number> {
  const command = "daemon-fleet-edge-backup-role",
    flag = (name: string) => daemonOption(argv, name),
    reject = (code: string, nextAction: string) => finish(daemonFailure(command, code, nextAction), 2),
    enabled = argv.includes("--enable"),
    disabled = argv.includes("--disable");
  if (enabled === disabled)
    return reject("invalid_field", "Pass exactly one of --enable or --disable.");
  const retentionFlag = flag("--retention-count");
  if (retentionFlag !== undefined && !/^(?:[1-9]|[12][0-9]|30)$/u.test(retentionFlag))
    return reject("invalid_field", "Use a retention count from 1 to 30.");
  const keyEnv = flag("--encryption-key-env");
  if (keyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(keyEnv))
    return reject("invalid_field", "Pass an environment variable name with --encryption-key-env.");
  const target = await resolveLocalDaemonTarget({
      rootDir: path.resolve(flag("--root") ?? process.cwd()),
      repoIdOverride: flag("--repo"),
      registrationMode: "remote-edge",
      userRoot,
      daemonId,
    }),
    config = readFleetEdgeConfig(userRoot, target.repoId);
  if (!config)
    return reject("fleet_edge_config_invalid", "Run `ha daemon fleet edge sync` once to register this edge before setting its backup role.");
  if (enabled && keyEnv === undefined && config.backupRole?.encryptionKeyEnv === undefined)
    return reject("invalid_field", "Pass --encryption-key-env when enabling a backup role for the first time.");
  const backupRole = updateFleetEdgeBackupRole(userRoot, target.repoId, {
    enabled,
    ...(retentionFlag === undefined ? {} : { retentionCount: Number(retentionFlag) }),
    ...(keyEnv === undefined ? {} : { encryptionKeyEnv: keyEnv }),
  });
  return finish(
    {
      command,
      ok: true,
      repoId: target.repoId,
      nodeId: config.nodeId,
      backupRole,
      backupDirectory: fleetEdgeBackupDirectory(userRoot, target.repoId, config.nodeId),
    },
    0,
  );
}
